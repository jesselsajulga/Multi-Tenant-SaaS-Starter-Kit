import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { SESSION_COOKIE_NAME } from '../src/auth/cookie';

// Only the two calls that would contact Google are faked.
describe('Google sign-in nonce', () => {
  let app: FastifyInstance;
  const frontend = process.env.FRONTEND_URL || 'http://localhost:3000';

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

  async function startSignIn() {
    const res = await app.inject({ method: 'GET', url: '/auth/sso/google' });
    const cookie = JSON.parse(res.cookies.find(({ name }) => name === 'sso_state')!.value);
    return { cookie, sentNonce: new URL(res.headers.location as string).searchParams.get('nonce') };
  }

  async function finishSignIn(cookie: { state: string }, tokenNonce?: string) {
    const email = `nonce-${randomUUID()}@example.com`;
    vi.spyOn(OAuth2Client.prototype, 'getToken').mockImplementation(async () => ({ tokens: { id_token: 'fake' }, res: null }));
    vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockImplementation(async () => ({
      getPayload: () => ({
        iss: 'https://accounts.google.com',
        sub: `sub-${randomUUID()}`,
        email,
        email_verified: true,
        nonce: tokenNonce,
      }),
    }));
    const res = await app.inject({
      method: 'GET',
      url: `/auth/sso/google/callback?code=c&state=${cookie.state}`,
      cookies: { sso_state: JSON.stringify(cookie) },
    });
    return {
      location: res.headers.location,
      hasSession: res.cookies.some(({ name }) => name === SESSION_COOKIE_NAME),
      users: await prisma.user.count({ where: { email } }),
    };
  }

  it('sends Google the nonce kept in the cookie, a new one each time', async () => {
    const first = await startSignIn();
    const second = await startSignIn();

    expect(first.sentNonce).toMatch(/^[\w-]{43}$/);
    expect(first.cookie.nonce).toBe(first.sentNonce);
    expect(second.sentNonce).not.toBe(first.sentNonce);
  });

  it('signs the user in when the token carries that nonce', async () => {
    const { cookie } = await startSignIn();

    expect(await finishSignIn(cookie, cookie.nonce)).toEqual({
      location: `${frontend}/organizations`,
      hasSession: true,
      users: 1,
    });
  });

  it('deletes expired sessions once signed in', async () => {
    const { id: userId } = await prisma.user.create({ data: { email: `expired-${randomUUID()}@example.com` } });
    const { id } = await prisma.session.create({
      data: { userId, tokenHash: randomUUID(), expiresAt: new Date(Date.now() - 1000) },
    });
    const { cookie } = await startSignIn();

    expect((await finishSignIn(cookie, cookie.nonce)).hasSession).toBe(true);
    await vi.waitFor(async () => {
      expect(await prisma.session.count({ where: { id } })).toBe(0);
    });
  });

  it.each([
    ['is different', true, 'another-nonce'],
    ['is missing from the token', true, undefined],
    ['is missing from the cookie', false, 'some-nonce'],
    ['is missing from both', false, undefined],
  ])('refuses the sign-in when the nonce %s', async (_case, inCookie, tokenNonce) => {
    const { cookie } = await startSignIn();
    if (!inCookie) delete cookie.nonce;

    expect(await finishSignIn(cookie, tokenNonce)).toEqual({
      location: `${frontend}/login?error=sso_failed`,
      hasSession: false,
      users: 0,
    });
  });
});
