import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { createTestUser, createTestOrg, markEmailVerified } from './test-utils';

// Sign-up does not verify email addresses. Someone who registers with an invited address
// must not get into the workspace unless they prove they own it: through the emailed token,
// or a verified Google sign-in.
describe('Invitation acceptance requires proof of email ownership', () => {
  let app: FastifyInstance;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let orgId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    owner = await createTestUser(app, 'proof-owner');
    orgId = (await createTestOrg(app, owner.cookies, 'Proof Org')).organization.id;
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function invite(email: string): Promise<string> {
    const res = await request(app.server)
      .post(`/organizations/${orgId}/invitations`)
      .set('Cookie', owner.cookies)
      .send({ email });
    expect(res.status).toBe(201);
    return res.body.invitationId;
  }

  // An invitation whose raw token the test knows, as if read from the email.
  async function inviteWithToken(email: string) {
    const token = crypto.randomBytes(32).toString('hex');
    const invitation = await prisma.organizationInvitation.create({
      data: {
        organizationId: orgId,
        email,
        inviterId: owner.userId,
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
        role: 'MEMBER',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { token, id: invitation.id };
  }

  const isMember = async (userId: string) =>
    (await prisma.organizationMember.count({ where: { organizationId: orgId, userId } })) > 0;

  it('an unverified account with the invited email cannot see, accept or decline the invitation in-app', async () => {
    // The attacker registers the address first, then the owner invites it.
    const squatter = await createTestUser(app, 'squatter');
    const inviteId = await invite(squatter.email);

    expect(await prisma.notification.count({ where: { invitationId: inviteId } })).toBe(0);

    const inbox = await request(app.server).get('/invitations/received').set('Cookie', squatter.cookies);
    expect(inbox.status).toBe(200);
    expect(inbox.body.invitations).toEqual([]);
    expect(inbox.body.emailVerificationRequired).toBe(true);

    const accept = await request(app.server).post(`/invitations/${inviteId}/accept`).set('Cookie', squatter.cookies);
    expect(accept.status).toBe(403);
    expect(accept.body.code).toBe('EMAIL_VERIFICATION_REQUIRED');

    const decline = await request(app.server).post(`/invitations/${inviteId}/decline`).set('Cookie', squatter.cookies);
    expect(decline.status).toBe(403);

    expect(await isMember(squatter.userId)).toBe(false);
    const invitation = await prisma.organizationInvitation.findUnique({ where: { id: inviteId } });
    expect(invitation?.status).toBe('PENDING');
  });

  it('the emailed token is proof: an unverified account accepts with it', async () => {
    const recipient = await createTestUser(app, 'token-recipient');
    const { token } = await inviteWithToken(recipient.email);

    const res = await request(app.server)
      .post('/invitations/accept')
      .set('Cookie', recipient.cookies)
      .send({ token });

    expect(res.status).toBe(200);
    expect(await isMember(recipient.userId)).toBe(true);
    const me = await request(app.server).get('/auth/me').set('Cookie', recipient.cookies);
    expect(me.body.user.emailVerified).toBe(true);
  });

  it('the token does not work for an account with a different email', async () => {
    const recipient = await createTestUser(app, 'token-owner');
    const other = await createTestUser(app, 'token-thief');
    const { token } = await inviteWithToken(recipient.email);

    const res = await request(app.server).post('/invitations/accept').set('Cookie', other.cookies).send({ token });

    expect(res.status).toBe(403);
    expect(await isMember(other.userId)).toBe(false);
  });

  it('a verified Google account accepts in-app and is notified', async () => {
    const recipient = await createTestUser(app, 'verified-recipient');
    await markEmailVerified(recipient.userId);
    const inviteId = await invite(recipient.email);

    expect(await prisma.notification.count({ where: { invitationId: inviteId, userId: recipient.userId } })).toBe(1);

    const res = await request(app.server).post(`/invitations/${inviteId}/accept`).set('Cookie', recipient.cookies);

    expect(res.status).toBe(200);
    expect(await isMember(recipient.userId)).toBe(true);
  });

  const revoke = (inviteId: string) =>
    request(app.server).delete(`/organizations/${orgId}/invitations/${inviteId}`).set('Cookie', owner.cookies);

  it('revoking does not notify an unverified account with the invited email', async () => {
    const squatter = await createTestUser(app, 'revoke-squatter');
    const inviteId = await invite(squatter.email);

    expect((await revoke(inviteId)).status).toBe(200);

    expect(await prisma.notification.count({ where: { userId: squatter.userId } })).toBe(0);
  });

  it('revoking notifies a verified account', async () => {
    const recipient = await createTestUser(app, 'revoke-verified');
    await markEmailVerified(recipient.userId);
    const inviteId = await invite(recipient.email);

    expect((await revoke(inviteId)).status).toBe(200);

    const revoked = await prisma.notification.count({
      where: { userId: recipient.userId, invitationId: inviteId, type: 'WORKSPACE_INVITATION_REVOKED' },
    });
    expect(revoked).toBe(1);
  });

  it('the direct member-add endpoint no longer exists', async () => {
    const target = await createTestUser(app, 'direct-add-target');

    const res = await request(app.server)
      .post(`/organizations/${orgId}/members`)
      .set('Cookie', owner.cookies)
      .send({ email: target.email });

    expect(res.status).toBe(404);
    expect(await isMember(target.userId)).toBe(false);
  });
});
