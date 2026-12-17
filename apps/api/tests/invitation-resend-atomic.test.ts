import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';

const failAudit = { on: false };

vi.mock('../src/email/transport', () => ({
  sendEmail: vi.fn(async () => {}),
  assertEmailConfigured: () => {},
}));
vi.mock('../src/audit/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/audit/logger')>();
  return {
    ...actual,
    createAuditLog: async (...args: Parameters<typeof actual.createAuditLog>) => {
      if (failAudit.on) throw new Error('audit insert failed');
      return actual.createAuditLog(...args);
    },
  };
});

import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { createTestUser, createTestOrg } from './test-utils';

// Resend rotates the link and writes its audit entry together: both or neither.
describe('Resend is atomic', () => {
  let app: FastifyInstance;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let orgId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    owner = await createTestUser(app, 'atomic-owner');
    orgId = (await createTestOrg(app, owner.cookies, 'Atomic Org')).organization.id;
  });

  afterAll(async () => {
    failAudit.on = false;
    await app.close();
  });

  it('a failed audit write leaves the old link working', async () => {
    const created = await request(app.server)
      .post(`/organizations/${orgId}/invitations`)
      .set('Cookie', owner.cookies)
      .send({ email: `atomic-${Date.now()}@example.com` });
    const id = created.body.invitationId as string;
    const before = await prisma.organizationInvitation.findUniqueOrThrow({ where: { id } });

    failAudit.on = true;
    const res = await request(app.server)
      .post(`/organizations/${orgId}/invitations/${id}/resend`)
      .set('Cookie', owner.cookies);
    failAudit.on = false;

    expect(res.status).toBe(500);
    const after = await prisma.organizationInvitation.findUniqueOrThrow({ where: { id } });
    expect(after.tokenHash).toBe(before.tokenHash);
    expect(after.expiresAt.getTime()).toBe(before.expiresAt.getTime());
  });
});
