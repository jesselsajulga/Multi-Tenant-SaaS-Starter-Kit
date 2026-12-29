import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { SESSION_COOKIE_NAME } from '../src/auth/cookie';
import { createTestUser, markEmailVerified } from './test-utils';

const ISSUER = 'https://accounts.google.com';

// Only the two calls that would contact Google are faked.
describe('Connecting Google to a password account', () => {
  let app: FastifyInstance;
  const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';
  const failure = (code: string) => `${frontend}/account?error=${code}`;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  async function newUser({ verified = true } = {}) {
    const { email, password, cookies, userId } = await createTestUser(app, 'link');
    if (verified) await markEmailVerified(userId);
    const session = decodeURIComponent(cookies[0].split(';')[0].slice(SESSION_COOKIE_NAME.length + 1));
    return { email, password, userId, session };
  }

  const start = (session: string | undefined, body: object, provider = 'google') =>
    app.inject({
      method: 'POST',
      url: `/auth/sso/${provider}/link`,
      cookies: session ? { [SESSION_COOKIE_NAME]: session } : {},
      payload: body,
    });

  const ssoCookie = (res: Awaited<ReturnType<typeof start>>) =>
    JSON.parse(res.cookies.find(({ name }) => name === 'sso_state')!.value);

  async function startLink(user: { session: string; password: string }) {
    const res = await start(user.session, { currentPassword: user.password });
    expect(res.statusCode).toBe(200);
    return ssoCookie(res);
  }

  // What Google's token says. `nonce` is the cookie's unless a test overrides it.
  type Token = { sub: string; email: string; email_verified?: boolean; nonce?: string };

  async function finish(cookie: { state: string; nonce: string; pkceVerifier: string }, session: string | undefined, token: Token, query?: string) {
    const getToken = vi
      .spyOn(OAuth2Client.prototype, 'getToken')
      .mockImplementation(async (_options: { codeVerifier?: string }) => ({ tokens: { id_token: 'fake' }, res: null }));
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockImplementation(async () => ({
      getPayload: () => ({ iss: ISSUER, email_verified: true, nonce: cookie.nonce, ...token }),
    }));
    const res = await app.inject({
      method: 'GET',
      url: `/auth/sso/google/callback?${query ?? `code=c&state=${cookie.state}`}`,
      cookies: { sso_state: JSON.stringify(cookie), ...(session ? { [SESSION_COOKIE_NAME]: session } : {}) },
    });
    return {
      location: res.headers.location,
      newSession: res.cookies.find(({ name }) => name === SESSION_COOKIE_NAME)?.value,
      askedGoogle: getToken.mock.calls.length > 0,
      sentVerifier: getToken.mock.calls[0]?.[0].codeVerifier,
    };
  }

  const identities = (userId: string) => prisma.identity.count({ where: { userId } });

  async function googleConnected(session: string) {
    const res = await app.inject({ method: 'GET', url: '/auth/me', cookies: { [SESSION_COOKIE_NAME]: session } });
    return res.json().user.googleConnected;
  }

  describe('starting', () => {
    it('returns a Google address carrying the state and nonce kept in the cookie', async () => {
      const user = await newUser();
      const res = await start(user.session, { currentPassword: user.password });

      expect(res.statusCode).toBe(200);
      const url = new URL(res.json().url);
      const cookie = ssoCookie(res);
      expect(url.origin).toBe('https://accounts.google.com');
      expect(url.searchParams.get('state')).toBe(cookie.state);
      expect(url.searchParams.get('nonce')).toBe(cookie.nonce);
      expect(cookie.linkUserId).toBe(user.userId);
      expect(url.searchParams.get('code_challenge')).toBe(
        createHash('sha256').update(cookie.pkceVerifier).digest('base64url'),
      );
      // Otherwise Google may reuse the one account the browser knows, with no way to pick another.
      expect(url.searchParams.get('prompt')).toBe('select_account');
    });

    it('refuses without a session', async () => {
      const res = await start(undefined, { currentPassword: 'x' });
      expect(res.statusCode).toBe(401);
      expect(res.cookies).toEqual([]);
    });

    it('refuses an unknown provider', async () => {
      const user = await newUser();
      expect((await start(user.session, { currentPassword: user.password }, 'nope')).statusCode).toBe(404);
    });

    it.each([
      ['wrong', { currentPassword: 'not-the-password' }],
      ['missing', {}],
    ])('refuses a %s password', async (_case, body) => {
      const user = await newUser();
      const res = await start(user.session, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('Current password is incorrect');
      expect(res.cookies).toEqual([]);
    });

    it('refuses an account with no password', async () => {
      const user = await newUser();
      await prisma.user.update({ where: { id: user.userId }, data: { passwordHash: null } });
      const res = await start(user.session, { currentPassword: user.password });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('This account has no password yet. Set one with a reset link.');
    });

    it('refuses an unverified email', async () => {
      const user = await newUser({ verified: false });
      const res = await start(user.session, { currentPassword: user.password });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('Verify your email first.');
      expect(res.cookies).toEqual([]);
    });
  });

  describe('returning from Google', () => {
    it('connects the account, whatever the letter case, and Google then signs in to it', async () => {
      const user = await newUser();
      const token = { sub: randomUUID(), email: user.email.toUpperCase() };
      expect(await googleConnected(user.session)).toBe(false);

      const cookie = await startLink(user);
      const linked = await finish(cookie, user.session, token);
      expect(linked.sentVerifier).toBe(cookie.pkceVerifier);
      expect(linked.location).toBe(`${frontend}/account`);
      expect(linked.newSession).toBeUndefined();
      expect(await identities(user.userId)).toBe(1);
      expect(await googleConnected(user.session)).toBe(true);

      const signIn = await app.inject({ method: 'GET', url: '/auth/sso/google' });
      const signedIn = await finish(ssoCookie(signIn), undefined, token);
      expect(signedIn.location).toBe(`${frontend}/organizations`);
      const me = await app.inject({
        method: 'GET',
        url: '/auth/me',
        cookies: { [SESSION_COOKIE_NAME]: signedIn.newSession! },
      });
      expect(me.json().user.id).toBe(user.userId);
    });

    it('accepts the same Google account again without a second row', async () => {
      const user = await newUser();
      const token = { sub: randomUUID(), email: user.email };
      await finish(await startLink(user), user.session, token);

      expect((await finish(await startLink(user), user.session, token)).location).toBe(`${frontend}/account`);
      expect(await identities(user.userId)).toBe(1);
    });

    it.each([
      ['has another address', { email: 'someone-else@example.com' }, 'google_email_mismatch'],
      ['has an unverified address', { email_verified: false }, 'email_not_verified'],
      ['carries another nonce', { nonce: 'another-nonce' }, 'sso_failed'],
    ])('refuses when the Google account %s', async (_case, override, code) => {
      const user = await newUser();
      const result = await finish(await startLink(user), user.session, { sub: randomUUID(), email: user.email, ...override });
      expect(result.location).toBe(failure(code));
      expect(await identities(user.userId)).toBe(0);
    });

    it('refuses when the account email is no longer verified', async () => {
      const user = await newUser();
      const cookie = await startLink(user);
      await prisma.user.update({ where: { id: user.userId }, data: { emailVerifiedAt: null } });

      const result = await finish(cookie, user.session, { sub: randomUUID(), email: user.email });
      expect(result.location).toBe(failure('email_not_verified'));
      expect(await identities(user.userId)).toBe(0);
    });

    it('refuses a Google account that belongs to another user', async () => {
      const [user, owner] = [await newUser(), await newUser()];
      const sub = randomUUID();
      await prisma.identity.create({ data: { userId: owner.userId, provider: 'google', issuer: ISSUER, subject: sub } });

      const result = await finish(await startLink(user), user.session, { sub, email: user.email });
      expect(result.location).toBe(failure('google_in_use'));
      expect(await identities(user.userId)).toBe(0);
      expect(await identities(owner.userId)).toBe(1);
    });

    it('refuses, without asking Google, when the user signed out or someone else signed in', async () => {
      const [user, other] = [await newUser(), await newUser()];
      const token = { sub: randomUUID(), email: user.email };

      for (const session of [undefined, other.session]) {
        const result = await finish(await startLink(user), session, token);
        expect(result.location).toBe(failure('sso_failed'));
        expect(result.askedGoogle).toBe(false);
        vi.restoreAllMocks();
      }
      expect(await identities(user.userId)).toBe(0);
      expect(await identities(other.userId)).toBe(0);
    });

    it.each([
      ['the state is wrong', 'code=c&state=wrong', 'sso_failed'],
      ['the user cancelled', 'error=access_denied', 'sso_cancelled'],
    ])('returns to the account page when %s', async (_case, query, code) => {
      const user = await newUser();
      const result = await finish(await startLink(user), user.session, { sub: randomUUID(), email: user.email }, query);
      expect(result.location).toBe(failure(code));
      expect(await identities(user.userId)).toBe(0);
    });

    it('an ordinary Google sign-in still never connects a password account', async () => {
      const user = await newUser();
      const signIn = await app.inject({ method: 'GET', url: '/auth/sso/google' });
      const result = await finish(ssoCookie(signIn), user.session, { sub: randomUUID(), email: user.email });
      expect(result.location).toBe(`${frontend}/login?error=account_exists_requires_linking`);
      expect(await identities(user.userId)).toBe(0);
    });
  });
});
