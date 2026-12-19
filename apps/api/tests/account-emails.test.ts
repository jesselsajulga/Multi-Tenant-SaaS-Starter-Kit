import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';

vi.mock('../src/email/transport', () => ({
  sendEmail: vi.fn(async () => {}),
  assertEmailConfigured: () => {},
}));

// Real hashing, wrapped so a test can change the password while a request is still hashing.
vi.mock('../src/auth/password', async (original) => {
  const real = await original<typeof import('../src/auth/password')>();
  return { hashPassword: vi.fn(real.hashPassword), verifyPassword: vi.fn(real.verifyPassword) };
});

import { hashPassword, verifyPassword } from '../src/auth/password';
import { sendEmail } from '../src/email/transport';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { createTestUser, createTestOrg } from './test-utils';

const sent = vi.mocked(sendEmail);
const NEW_PASSWORD = 'AnotherStrong456!';

describe('Account emails', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    sent.mockReset();
    sent.mockResolvedValue(undefined);
  });

  const post = (path: string, body?: object, cookies: string[] = []) =>
    request(app.server).post(path).set('Cookie', cookies).send(body);
  const me = (cookies: string[]) => request(app.server).get('/auth/me').set('Cookie', cookies);
  const login = (email: string, password: string) => post('/auth/login', { email, password });

  // The newest link of this kind emailed to `to`. Sign-up and forgot-password send after responding.
  async function tokenFor(to: string, page: 'verify-email' | 'reset-password', nth = 1): Promise<string> {
    return vi.waitFor(() => {
      const tokens = sent.mock.calls
        .filter(([message]) => message.to === to)
        .map(([message]) => new RegExp(`/${page}\\?token=([a-f0-9]{64})`).exec(message.text)?.[1])
        .filter((token) => token !== undefined);
      expect(tokens).toHaveLength(nth);
      return tokens[nth - 1]!;
    });
  }

  async function resetTokenFor(email: string, nth = 1) {
    expect((await post('/auth/forgot-password', { email })).status).toBe(200);
    return tokenFor(email, 'reset-password', nth);
  }

  describe('email verification', () => {
    it('sign-up emails a link that verifies the signed-in account, once', async () => {
      const user = await createTestUser(app, 'verify');
      expect((await me(user.cookies)).body.user.emailVerified).toBe(false);
      const token = await tokenFor(user.email, 'verify-email');

      expect((await post('/auth/verify-email', { token }, user.cookies)).status).toBe(200);
      expect((await me(user.cookies)).body.user.emailVerified).toBe(true);
      expect(await prisma.emailToken.count({ where: { userId: user.userId } })).toBe(0);
    });

    it('needs a session for the same account, so a victim cannot verify a squatter', async () => {
      const squatter = await createTestUser(app, 'squatter');
      const other = await createTestUser(app, 'other');
      const token = await tokenFor(squatter.email, 'verify-email');

      expect((await post('/auth/verify-email', { token })).status).toBe(401);
      expect((await post('/auth/verify-email', { token }, other.cookies)).status).toBe(400);
      expect((await me(squatter.cookies)).body.user.emailVerified).toBe(false);
      expect((await me(other.cookies)).body.user.emailVerified).toBe(false);
    });

    it('resend replaces the link; an expired link is refused', async () => {
      const user = await createTestUser(app, 'resend');
      const first = await tokenFor(user.email, 'verify-email');
      const res = await post('/auth/verify-email/resend', undefined, user.cookies);
      expect(res.body.emailSent).toBe(true);
      const second = await tokenFor(user.email, 'verify-email', 2);

      expect((await post('/auth/verify-email', { token: first }, user.cookies)).status).toBe(400);
      await prisma.emailToken.updateMany({ where: { userId: user.userId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await post('/auth/verify-email', { token: second }, user.cookies)).status).toBe(400);
    });

    it('a mail failure does not fail sign-up, is reported on resend, and logs no link or address', async () => {
      sent.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1025'));
      const errors = vi.spyOn(app.log, 'error');
      const user = await createTestUser(app, 'mailfail');

      const res = await post('/auth/verify-email/resend', undefined, user.cookies);

      expect(res.status).toBe(200);
      expect(res.body.emailSent).toBe(false);
      expect(errors).toHaveBeenCalled();
      const logged = JSON.stringify(errors.mock.calls);
      expect(logged).not.toContain('token=');
      expect(logged).not.toContain(user.email);
      errors.mockRestore();
    });

    it('shows invitations that were waiting for the address, in-app', async () => {
      const owner = await createTestUser(app, 'waiting-owner');
      const { organization } = await createTestOrg(app, owner.cookies, 'Waiting Org');
      const invitee = await createTestUser(app, 'waiting-invitee');
      const invite = await post(`/organizations/${organization.id}/invitations`, { email: invitee.email }, owner.cookies);
      expect(invite.status).toBe(201);
      const where = { userId: invitee.userId, invitationId: invite.body.invitationId };
      expect(await prisma.notification.count({ where })).toBe(0);

      const token = await tokenFor(invitee.email, 'verify-email');
      expect((await post('/auth/verify-email', { token }, invitee.cookies)).status).toBe(200);

      expect(await prisma.notification.count({ where })).toBe(1);
      const accept = await post(`/invitations/${invite.body.invitationId}/accept`, undefined, invitee.cookies);
      expect(accept.status).toBe(200);
    });

    it('an unverified user cannot create a workspace until they verify', async () => {
      const user = await createTestUser(app, 'no-workspace');
      const create = () => post('/organizations', { name: 'Too Early' }, user.cookies);

      const refused = await create();
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('EMAIL_VERIFICATION_REQUIRED');
      expect(await prisma.organizationMember.count({ where: { userId: user.userId } })).toBe(0);

      const token = await tokenFor(user.email, 'verify-email');
      expect((await post('/auth/verify-email', { token }, user.cookies)).status).toBe(200);
      expect((await create()).status).toBe(201);
    });

    it('an unverified owner cannot send or resend invitations', async () => {
      const owner = await createTestUser(app, 'unverified-owner');
      const { organization } = await createTestOrg(app, owner.cookies, 'Unverified Org');
      const base = `/organizations/${organization.id}/invitations`;
      const invite = await post(base, { email: 'someone@example.com' }, owner.cookies);
      expect(invite.status).toBe(201);
      await prisma.user.update({ where: { id: owner.userId }, data: { emailVerifiedAt: null } });

      for (const res of [
        await post(base, { email: 'else@example.com' }, owner.cookies),
        await post(`${base}/${invite.body.invitationId}/resend`, undefined, owner.cookies),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('EMAIL_VERIFICATION_REQUIRED');
      }
    });
  });

  describe('password reset', () => {
    it('sets the password, verifies the email, signs out every session, and works once', async () => {
      const user = await createTestUser(app, 'reset');
      const token = await resetTokenFor(user.email);

      expect((await post('/auth/reset-password', { token, password: NEW_PASSWORD })).status).toBe(200);

      expect((await me(user.cookies)).status).toBe(401);
      expect((await login(user.email, user.password)).status).toBe(401);
      expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
      const saved = await prisma.user.findUnique({ where: { id: user.userId } });
      expect(saved?.emailVerifiedAt).toBeInstanceOf(Date);
      expect((await post('/auth/reset-password', { token, password: 'YetAnother789!' })).status).toBe(400);
    });

    it('only one of two simultaneous uses of a link wins', async () => {
      const user = await createTestUser(app, 'reset-race');
      const token = await resetTokenFor(user.email);

      const results = await Promise.all(
        ['FirstChoice123!', 'SecondChoice123!'].map((password) => post('/auth/reset-password', { token, password }))
      );

      expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
    });

    it('answers the same for an unknown address and emails nobody', async () => {
      const user = await createTestUser(app, 'known');
      const known = await post('/auth/forgot-password', { email: user.email });
      const unknownEmail = `unknown-${Date.now()}@example.com`;
      const unknown = await post('/auth/forgot-password', { email: unknownEmail });

      expect(unknown.status).toBe(known.status);
      expect(unknown.body).toEqual(known.body);
      await tokenFor(user.email, 'reset-password');
      expect(sent.mock.calls.some(([message]) => message.to === unknownEmail)).toBe(false);
    });

    it('refuses expired links, verification links, and short passwords', async () => {
      const user = await createTestUser(app, 'reset-bad');
      const verifyToken = await tokenFor(user.email, 'verify-email');
      const token = await resetTokenFor(user.email);

      expect((await post('/auth/reset-password', { token, password: 'short' })).status).toBe(400);
      expect((await post('/auth/reset-password', { token: verifyToken, password: NEW_PASSWORD })).status).toBe(400);
      await prisma.emailToken.updateMany({ where: { userId: user.userId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await post('/auth/reset-password', { token, password: NEW_PASSWORD })).status).toBe(400);
      expect((await login(user.email, user.password)).status).toBe(200);
    });

    it('stores only a hash of the token', async () => {
      const user = await createTestUser(app, 'hash');
      const token = await resetTokenFor(user.email);
      const rows = await prisma.emailToken.findMany({ where: { userId: user.userId } });
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).not.toContain(token);
    });
  });

  describe('password change', () => {
    it('keeps this session, signs out the others, and kills an unused reset link', async () => {
      const user = await createTestUser(app, 'change');
      const other = (await login(user.email, user.password)).headers['set-cookie'] as unknown as string[];
      const resetToken = await resetTokenFor(user.email);

      const res = await post('/auth/change-password', { currentPassword: user.password, newPassword: NEW_PASSWORD }, user.cookies);

      expect(res.status).toBe(200);
      expect((await me(user.cookies)).status).toBe(200);
      expect((await me(other)).status).toBe(401);
      expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
      expect((await post('/auth/reset-password', { token: resetToken, password: 'YetAnother789!' })).status).toBe(400);
    });

    it('a change already under way cannot overwrite a reset that finished first', async () => {
      const user = await createTestUser(app, 'change-race');
      const resetHash = await hashPassword('ResetByOwner123!');
      vi.mocked(hashPassword).mockImplementationOnce(async () => {
        await prisma.user.update({ where: { id: user.userId }, data: { passwordHash: resetHash } });
        return 'hash-of-the-attackers-password';
      });

      const res = await post('/auth/change-password', { currentPassword: user.password, newPassword: NEW_PASSWORD }, user.cookies);

      expect(res.status).toBe(400);
      expect((await prisma.user.findUnique({ where: { id: user.userId } }))?.passwordHash).toBe(resetHash);
    });

    it('a sign-in already under way with the old password gets no session', async () => {
      const user = await createTestUser(app, 'login-race');
      const resetHash = await hashPassword('ResetByOwner123!');
      vi.mocked(verifyPassword).mockImplementationOnce(async () => {
        await prisma.user.update({ where: { id: user.userId }, data: { passwordHash: resetHash } });
        await prisma.session.deleteMany({ where: { userId: user.userId } });
        return true; // the old password was right when it was checked
      });

      expect((await login(user.email, user.password)).status).toBe(401);
      expect(await prisma.session.count({ where: { userId: user.userId } })).toBe(0);
    });

    it('refuses a wrong current password, a short new one, no session, and accounts without a password', async () => {
      const user = await createTestUser(app, 'change-bad');
      const change = (currentPassword: string, newPassword: string, cookies = user.cookies) =>
        post('/auth/change-password', { currentPassword, newPassword }, cookies);

      expect((await change('wrong-password', NEW_PASSWORD)).status).toBe(400);
      expect((await change(user.password, 'short')).status).toBe(400);
      expect((await change(user.password, NEW_PASSWORD, [])).status).toBe(401);
      await prisma.user.update({ where: { id: user.userId }, data: { passwordHash: null } });
      expect((await change(user.password, NEW_PASSWORD)).status).toBe(400);
    });
  });
});
