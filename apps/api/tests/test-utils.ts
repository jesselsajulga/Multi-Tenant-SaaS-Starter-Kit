import crypto from 'node:crypto';
import request from 'supertest';
import { FastifyInstance } from 'fastify';
import { vi } from 'vitest';

// Captures the log lines as written, after the app's serializers. A spy on app.log sees the raw
// request object instead, which is never logged.
export function captureLogs(app: FastifyInstance) {
  const symbol = Object.getOwnPropertySymbols(app.log).find((s) => s.description === 'pino.stream');
  if (!symbol) throw new Error('The logger has no pino stream');
  const stream = (app.log as unknown as Record<symbol, { write(line: string): unknown }>)[symbol]!;
  const write = vi.spyOn(stream, 'write');
  return { text: () => write.mock.calls.map(([line]) => line).join(''), restore: () => write.mockRestore() };
}

// The app's proof that the user owns their address, which sending invitations requires.
export async function markEmailVerified(userId: string) {
  // Imported here, never at the top: src/db binds DATABASE_URL when first loaded, and the
  // storage integration suites import this file before switching to the isolated database.
  const { prisma } = await import('../src/db');
  await prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
}

// Gives an invitation a token the test knows, as if read from the email. The real one is only
// stored as a hash.
export async function knownInviteToken(invitationId: string): Promise<string> {
  const { prisma } = await import('../src/db');
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  await prisma.organizationInvitation.update({ where: { id: invitationId }, data: { tokenHash } });
  return token;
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

// Verifies the owner's email first: creating a workspace requires it.
export async function createTestOrg(app: FastifyInstance, cookies: string[], name: string = 'Test Org') {
  const me = await request(app.server).get('/auth/me').set('Cookie', cookies);
  await markEmailVerified(me.body.user.id);

  const response = await request(app.server)
    .post('/organizations')
    .set('Cookie', cookies)
    .send({ name: `${name}-${Date.now()}` });

  if (response.status !== 201) {
    throw new Error(`Failed to create test org: ${response.text}`);
  }

  return response.body;
}
