import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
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
import { getTenantPrisma } from '../src/db';
import { sendEmail } from '../src/email/transport';
import { adminDb } from './admin-db';
import { createTestUser, createTestOrg } from './test-utils';

// A change and its audit entry are saved together: both or neither.
describe('Workspace writes are atomic with their audit entry', () => {
  let app: FastifyInstance;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let orgId: string;
  let projectId: string;
  let folderId: string;

  const send = (method: 'post' | 'put' | 'delete', url: string, body?: object) =>
    request(app.server)[method](url).set('Cookie', owner.cookies).set('x-organization-id', orgId).send(body);

  async function sendWithFailingAudit(...args: Parameters<typeof send>) {
    failAudit.on = true;
    try {
      const res = await send(...args);
      expect(res.status).toBe(500);
    } finally {
      failAudit.on = false;
    }
  }

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    owner = await createTestUser(app, 'atomic-writes');
    orgId = (await createTestOrg(app, owner.cookies, 'Atomic Writes')).organization.id;
    projectId = (await send('post', '/projects', { name: 'Kept project' })).body.project.id;
    folderId = (await send('post', `/projects/${projectId}/folders`, { name: 'Kept folder' })).body.folder.id;
  });

  afterEach(() => {
    vi.mocked(sendEmail).mockClear();
  });

  afterAll(async () => {
    await app.close();
  });

  it('creating a project', async () => {
    await sendWithFailingAudit('post', '/projects', { name: 'Lost project' });
    expect(await adminDb.project.count({ where: { organizationId: orgId, name: 'Lost project' } })).toBe(0);
  });

  it('updating a project', async () => {
    await sendWithFailingAudit('put', `/projects/${projectId}`, { name: 'Renamed' });
    expect((await adminDb.project.findUniqueOrThrow({ where: { id: projectId } })).name).toBe('Kept project');
  });

  it('creating a folder', async () => {
    await sendWithFailingAudit('post', `/projects/${projectId}/folders`, { name: 'Lost folder' });
    expect(await adminDb.folder.count({ where: { projectId, name: 'Lost folder' } })).toBe(0);
  });

  it('renaming a folder', async () => {
    await sendWithFailingAudit('put', `/projects/${projectId}/folders/${folderId}`, { name: 'Renamed' });
    expect((await adminDb.folder.findUniqueOrThrow({ where: { id: folderId } })).name).toBe('Kept folder');
  });

  it('creating an invitation, which then also sends no email', async () => {
    const email = `lost-${Date.now()}@example.com`;
    await sendWithFailingAudit('post', `/organizations/${orgId}/invitations`, { email });
    expect(await adminDb.organizationInvitation.count({ where: { organizationId: orgId, email } })).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('revoking an invitation, which then also sends no email', async () => {
    const created = await send('post', `/organizations/${orgId}/invitations`, { email: `kept-${Date.now()}@example.com` });
    const id = created.body.invitationId as string;
    vi.mocked(sendEmail).mockClear();

    await sendWithFailingAudit('delete', `/organizations/${orgId}/invitations/${id}`);
    expect((await adminDb.organizationInvitation.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a workspace transaction still sees and writes only its own workspace', async () => {
    const other = (await createTestOrg(app, owner.cookies, 'Atomic Other')).organization.id;
    const seen = await getTenantPrisma(other).$transaction(async (tx) => {
      const [{ role }] = await tx.$queryRaw<{ role: string }[]>`SELECT current_user::text AS role`;
      return { role, projects: await tx.project.count() };
    });
    expect(seen).toEqual({ role: 'app_user', projects: 0 });
    await expect(
      getTenantPrisma(other).$transaction((tx) => tx.project.create({ data: { name: 'Foreign', organizationId: orgId } }))
    ).rejects.toThrow(/row-level security/i);
  });
});
