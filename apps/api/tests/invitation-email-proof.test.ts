import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { adminDb } from './admin-db';
import { createTestUser, createTestOrg, markEmailVerified } from './test-utils';

// Sign-up does not verify email addresses. Someone who registers with an invited address
// must not get into the workspace unless they prove they own it, through the emailed token.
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
    const invitation = await adminDb.organizationInvitation.create({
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

  it('knowing the invitation id is not enough: there is no in-app way to respond, even verified', async () => {
    const recipient = await createTestUser(app, 'no-in-app');
    await markEmailVerified(recipient.userId);
    const inviteId = await invite(recipient.email);

    expect((await request(app.server).get('/invitations/received').set('Cookie', recipient.cookies)).status).toBe(404);
    for (const action of ['accept', 'decline']) {
      const res = await request(app.server).post(`/invitations/${inviteId}/${action}`).set('Cookie', recipient.cookies);
      expect(res.status).toBe(404);
    }

    expect(await isMember(recipient.userId)).toBe(false);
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

  const revoke = (inviteId: string) =>
    request(app.server).delete(`/organizations/${orgId}/invitations/${inviteId}`).set('Cookie', owner.cookies);

  it('inviting and revoking create no notification, even for a verified account', async () => {
    const recipient = await createTestUser(app, 'revoke-verified');
    await markEmailVerified(recipient.userId);
    const inviteId = await invite(recipient.email);

    expect((await revoke(inviteId)).status).toBe(200);

    expect(await prisma.notification.count({ where: { userId: recipient.userId } })).toBe(0);
  });

  it('accepting and declining at once leaves one outcome, everywhere', async () => {
    const recipient = await createTestUser(app, 'both');
    const { token, id } = await inviteWithToken(recipient.email);
    const respond = (action: string) =>
      request(app.server).post(`/invitations/${action}`).set('Cookie', recipient.cookies).send({ token });

    const statuses = (await Promise.all([respond('accept'), respond('reject')])).map((res) => res.status);

    expect([...statuses].sort()).toEqual([200, 409]);
    const accepted = statuses[0] === 200;
    const { status } = await prisma.organizationInvitation.findUniqueOrThrow({ where: { id } });
    expect(status).toBe(accepted ? 'ACCEPTED' : 'REJECTED');
    expect(await isMember(recipient.userId)).toBe(accepted);
    const declines = await prisma.auditLog.count({ where: { action: 'MEMBER_INVITATION_DECLINED', resourceId: id } });
    expect(declines).toBe(accepted ? 0 : 1);
  });

  it('declining twice at once is recorded once', async () => {
    const recipient = await createTestUser(app, 'twice');
    const { token, id } = await inviteWithToken(recipient.email);
    const reject = () => request(app.server).post('/invitations/reject').set('Cookie', recipient.cookies).send({ token });

    const statuses = (await Promise.all([reject(), reject()])).map((res) => res.status).sort();

    expect(statuses).toEqual([200, 409]);
    expect(await prisma.auditLog.count({ where: { action: 'MEMBER_INVITATION_DECLINED', resourceId: id } })).toBe(1);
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
