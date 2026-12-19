import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { buildApp, serializeRequestForLog } from '../src/app';

describe('Rate limiting', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    // On by default; the rest of the suite runs without it (see buildApp).
    app = buildApp({ rateLimiting: true });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const login = (email: string) =>
    request(app.server).post('/auth/login').send({ email, password: 'wrong-password' });

  it('stops password guessing on one account after 10 attempts in 15 minutes', async () => {
    const email = `target-${randomUUID()}@example.com`;
    for (let i = 0; i < 10; i++) {
      expect((await login(email)).status).toBe(401);
    }

    const blocked = await login(email);
    expect(blocked.status).toBe(429);

    // Same address, different account: not locked out by someone else's guessing.
    expect((await login(`other-${randomUUID()}@example.com`)).status).toBe(401);
  });

  it('treats differently-cased spellings of an email as one account', async () => {
    const email = `case-${randomUUID()}@example.com`;
    for (let i = 0; i < 10; i++) {
      await login(i % 2 ? email : email.toUpperCase());
    }

    expect((await login(email)).status).toBe(429);
  });

  it('limits password reset emails per address', async () => {
    const forgot = (email: string) => request(app.server).post('/auth/forgot-password').send({ email });
    const email = `reset-${randomUUID()}@example.com`;
    for (let i = 0; i < 5; i++) {
      expect((await forgot(email)).status).toBe(200);
    }

    expect((await forgot(email)).status).toBe(429);
    expect((await forgot(`other-${randomUUID()}@example.com`)).status).toBe(200);
  });

  it('limits verification resends whatever the body says', async () => {
    let last = 0;
    for (let i = 0; i < 6; i++) {
      last = (await request(app.server).post('/auth/verify-email/resend').send({ email: `${i}@example.com` })).status;
    }

    expect(last).toBe(429);
  });

  it('limits invitation token checks per client', async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) {
      last = (await request(app.server).get(`/invitations/verify?token=guess-${i}`)).status;
    }

    expect(last).toBe(429);
  });
});

describe('Request logging', () => {
  it('logs request URLs without their query string', () => {
    const entry = serializeRequestForLog({
      method: 'GET',
      url: '/auth/sso/google/callback?code=4/secret-code&state=secret-state',
      host: 'localhost:4000',
      ip: '127.0.0.1',
      socket: { remotePort: 51234 },
    } as unknown as FastifyRequest);

    expect(entry).toEqual({
      method: 'GET',
      url: '/auth/sso/google/callback',
      host: 'localhost:4000',
      remoteAddress: '127.0.0.1',
      remotePort: 51234,
    });
  });
});
