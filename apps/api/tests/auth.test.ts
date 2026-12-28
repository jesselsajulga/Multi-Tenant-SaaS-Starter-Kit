import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { buildApp } from '../src/app';
import { FastifyInstance } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { prisma } from '../src/db';
import { SESSION_COOKIE_NAME } from '../src/auth/cookie';

describe('Authentication API', () => {
  let app: FastifyInstance;
  const testEmail = `test-auth-${Date.now()}@example.com`;
  const testPassword = 'StrongPassword123!';

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST /auth/register', () => {
    it('should successfully register a new user', async () => {
      const response = await request(app.server)
        .post('/auth/register')
        .send({ email: testEmail, password: testPassword });

      expect(response.status).toBe(201);
      expect(response.body).toHaveProperty('user');
      expect(response.body.user.email).toBe(testEmail);
    });

    it('should reject duplicate registration with 409 Conflict', async () => {
      const response = await request(app.server)
        .post('/auth/register')
        .send({ email: testEmail, password: testPassword });

      expect(response.status).toBe(409);
      expect(response.body.error).toContain('Email is already registered');
    });
  });

  describe('POST /auth/login', () => {
    it('should login successfully with correct credentials', async () => {
      const response = await request(app.server)
        .post('/auth/login')
        .send({ email: testEmail, password: testPassword });

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('user');
      expect(response.body.user.email).toBe(testEmail);
      // Session behavior
      expect(response.headers['set-cookie']).toBeDefined();
      expect(response.headers['set-cookie'][0]).toContain('session=');
      expect(response.headers['set-cookie'][0]).toContain('HttpOnly');
    });

    it('should reject login with wrong password (401)', async () => {
      const response = await request(app.server)
        .post('/auth/login')
        .send({ email: testEmail, password: 'WrongPassword123!' });

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Invalid email or password');
    });

    it('should reject login with unknown user (401)', async () => {
      const response = await request(app.server)
        .post('/auth/login')
        .send({ email: 'nonexistent@example.com', password: testPassword });

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('Invalid email or password');
    });
  });

  describe('GET /auth/me', () => {
    it('should retrieve session for authenticated user', async () => {
      // First login to get a cookie
      const loginResponse = await request(app.server)
        .post('/auth/login')
        .send({ email: testEmail, password: testPassword });
        
      const cookies = loginResponse.headers['set-cookie'];

      // Then request /auth/me
      const response = await request(app.server)
        .get('/auth/me')
        .set('Cookie', cookies);

      expect(response.status).toBe(200);
      expect(response.body.user.email).toBe(testEmail);
    });

    it('should reject unauthenticated access', async () => {
      const response = await request(app.server).get('/auth/me');
      
      expect(response.status).toBe(401);
    });
  });

  describe('Expired sessions', () => {
    const newSession = async (msFromNow: number) => {
      const { id: userId } = await prisma.user.create({ data: { email: `expired-${randomUUID()}@example.com` } });
      const token = randomUUID();
      const { id } = await prisma.session.create({
        data: {
          userId,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          expiresAt: new Date(Date.now() + msFromNow),
        },
      });
      return { id, token };
    };

    it("a sign-in deletes everyone's expired sessions and keeps active ones", async () => {
      const expired = await newSession(-1000);
      const active = await newSession(60_000);

      const response = await request(app.server)
        .post('/auth/login')
        .send({ email: testEmail, password: testPassword });
      expect(response.status).toBe(200);

      await vi.waitFor(async () => {
        expect(await prisma.session.count({ where: { id: expired.id } })).toBe(0);
      });
      expect(await prisma.session.count({ where: { id: active.id } })).toBe(1);
    });

    it('simultaneous requests with one expired session all get 401', async () => {
      const { id, token } = await newSession(-1000);

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          app.inject({ method: 'GET', url: '/auth/me', cookies: { [SESSION_COOKIE_NAME]: token } }),
        ),
      );

      expect(responses.map(({ statusCode }) => statusCode)).toEqual(Array(10).fill(401));
      expect(await prisma.session.count({ where: { id } })).toBe(0);
    });
  });
});
