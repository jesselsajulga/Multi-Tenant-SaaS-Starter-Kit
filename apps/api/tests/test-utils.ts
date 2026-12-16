import request from 'supertest';
import { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';

// What a Google sign-in with a verified email leaves behind: the app's proof that the
// user owns their address, which in-app invitation access requires.
export async function markEmailVerified(userId: string) {
  // Imported here, never at the top: src/db binds DATABASE_URL when first loaded, and the
  // storage integration suites import this file before switching to the isolated database.
  const { prisma } = await import('../src/db');
  await prisma.identity.create({
    data: { userId, provider: 'google', issuer: 'https://accounts.google.com', subject: `test-${randomUUID()}` },
  });
}

export async function createTestUser(app: FastifyInstance, prefix: string = 'test') {
  const email = `${prefix}-${Date.now()}-${Math.random().toString(36).substring(7)}@example.com`;
  const password = 'StrongPassword123!';

  const response = await request(app.server)
    .post('/auth/register')
    .send({ email, password });

  if (response.status !== 201) {
    throw new Error(`Failed to create test user: ${response.text}`);
  }

  const loginResponse = await request(app.server)
    .post('/auth/login')
    .send({ email, password });

  if (loginResponse.status !== 200) {
    throw new Error(`Failed to login test user: ${loginResponse.text}`);
  }

  const setCookieHeader = loginResponse.headers['set-cookie'];
  const cookies: string[] = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string'
      ? [setCookieHeader]
      : [];
  return { email, password, cookies, userId: loginResponse.body.user.id };
}

export async function createTestOrg(app: FastifyInstance, cookies: string[], name: string = 'Test Org') {
  const response = await request(app.server)
    .post('/organizations')
    .set('Cookie', cookies)
    .send({ name: `${name}-${Date.now()}` });

  if (response.status !== 201) {
    throw new Error(`Failed to create test org: ${response.text}`);
  }

  return response.body;
}
