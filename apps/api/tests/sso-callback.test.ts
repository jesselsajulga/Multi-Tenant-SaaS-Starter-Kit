import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';

// Every failed Google sign-in lands back on the login page with a known code, never a raw JSON page.
// These paths stop before any database access.
describe('SSO callback failures redirect to the login page', () => {
  let app: FastifyInstance;
  const login = (code: string) => `${process.env.FRONTEND_URL || 'http://localhost:3000'}/login?error=${code}`;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const callback = (query: string, cookie?: string) =>
    app.inject({
      method: 'GET',
      url: `/auth/sso/google/callback${query}`,
      headers: cookie ? { cookie } : {},
    });

  it('the user cancelled at Google', async () => {
    const res = await callback('?error=access_denied');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(login('sso_cancelled'));
  });

  it('code or state missing', async () => {
    const res = await callback('?state=only-state');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(login('sso_failed'));
  });

  it('state cookie missing (expired)', async () => {
    const res = await callback('?code=c&state=s');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(login('sso_failed'));
  });

  it('state mismatch is still refused, and redirected', async () => {
    const cookie = `sso_state=${encodeURIComponent(JSON.stringify({ state: 'other', pkceVerifier: 'v', provider: 'google' }))}`;
    const res = await callback('?code=c&state=s', cookie);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(login('sso_failed'));
  });

  it.each(['not-json', 'null'])('state cookie is malformed: %s', async (value) => {
    const res = await callback('?code=c&state=s', `sso_state=${value}`);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(login('sso_failed'));
  });

  it('unknown provider', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/sso/nope/callback?code=c&state=s' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(login('sso_failed'));
  });
});
