import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { getTenantPrisma, prisma } from '../src/db';
import { adminDb } from './admin-db';
import { createTestUser, createTestOrg } from './test-utils';

const VECTOR = `[${Array(1024).fill(0.1).join(',')}]`;

async function addIndexedFile(organizationId: string, projectId: string, folderId: string | null = null) {
  const file = await adminDb.file.create({
    data: {
      name: 'notes.md', originalName: 'notes.md', mimeType: 'text/markdown', size: 10n,
      storageKey: `test/${randomUUID()}`, status: 'READY', organizationId, projectId, folderId,
    },
  });
  await adminDb.documentIndex.create({ data: { fileId: file.id, organizationId, status: 'READY' } });
  await adminDb.$executeRaw`
    INSERT INTO "DocumentChunk" ("id", "organizationId", "fileId", "ordinal", "content", "embedding")
    VALUES (${randomUUID()}, ${organizationId}, ${file.id}, 0, 'refund policy', ${VECTOR}::vector)`;
  return file.id;
}

const insertChunk = (asOrg: string, organizationId: string, fileId: string) =>
  getTenantPrisma(asOrg).$transaction((tx) => tx.$executeRaw`
    INSERT INTO "DocumentChunk" ("id", "organizationId", "fileId", "ordinal", "content", "embedding")
    VALUES (${randomUUID()}, ${organizationId}, ${fileId}, 1, 'x', ${VECTOR}::vector)`);

// Counts rows left for a file, as the tables' owner.
const rowsFor = async (fileId: string) => [
  await adminDb.documentIndex.count({ where: { fileId } }),
  await adminDb.documentChunk.count({ where: { fileId } }),
];

describe('document index isolation', () => {
  let app: FastifyInstance;
  let cookies: string[];
  let orgA: string, orgB: string, projectA: string, projectB: string, fileA: string, fileB: string;

  const newProject = async (organizationId: string) =>
    (await adminDb.project.create({ data: { name: 'Docs', organizationId } })).id;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    cookies = (await createTestUser(app, 'ai-rls')).cookies;
    orgA = (await createTestOrg(app, cookies, 'AI A')).organization.id;
    orgB = (await createTestOrg(app, cookies, 'AI B')).organization.id;
    projectA = await newProject(orgA);
    projectB = await newProject(orgB);
    fileA = await addIndexedFile(orgA, projectA);
    fileB = await addIndexedFile(orgB, projectB);
  });

  afterAll(async () => {
    await app.close();
    await adminDb.$disconnect();
  });

  it('reads only its own chunks and index rows', async () => {
    const db = getTenantPrisma(orgA);
    expect((await db.documentChunk.findMany()).map((c) => c.fileId)).toEqual([fileA]);
    expect((await db.documentIndex.findMany()).map((d) => d.fileId)).toEqual([fileA]);
  });

  it('can add a chunk to its own file', async () => {
    const own = await addIndexedFile(orgA, projectA);
    expect(await insertChunk(orgA, orgA, own)).toBe(1);
    await adminDb.file.delete({ where: { id: own } });
  });

  it('cannot write a chunk for another organization', async () => {
    await expect(insertChunk(orgA, orgB, fileB)).rejects.toThrow(/row-level security/);
  });

  it("cannot attach its chunk to another organization's file", async () => {
    await expect(insertChunk(orgA, orgA, fileB)).rejects.toThrow(/foreign key|DocumentChunk_fileId/i);
  });

  it("cannot change another organization's index row", async () => {
    const { count } = await getTenantPrisma(orgA).documentIndex.updateMany({
      where: { fileId: fileB }, data: { status: 'FAILED' },
    });
    expect(count).toBe(0);
  });

  it('removes the index row and chunks with the file, for both logins', async () => {
    const [asTenant, asSystem] = [await addIndexedFile(orgA, projectA), await addIndexedFile(orgA, projectA)];
    await getTenantPrisma(orgA).file.delete({ where: { id: asTenant } });
    await prisma.file.delete({ where: { id: asSystem } });
    expect(await rowsFor(asTenant)).toEqual([0, 0]);
    expect(await rowsFor(asSystem)).toEqual([0, 0]);
  });

  it('removes the chunks when a folder, project or organization is deleted', async () => {
    const org = (await createTestOrg(app, cookies, 'AI delete')).organization.id;
    await adminDb.aiAccess.create({ data: { organizationId: org } });
    const project = await newProject(org);
    const folder = (await adminDb.folder.create({ data: { name: 'F', organizationId: org, projectId: project } })).id;
    const inFolder = await addIndexedFile(org, project, folder);
    const inProject = await addIndexedFile(org, project);
    const inOrg = await addIndexedFile(org, await newProject(org));
    const del = (url: string) => request(app.server).delete(url).set('Cookie', cookies).set('x-organization-id', org);

    expect((await del(`/projects/${project}/folders/${folder}`)).status).toBeLessThan(300);
    expect(await rowsFor(inFolder)).toEqual([0, 0]);
    expect(await rowsFor(inProject)).toEqual([1, 1]);

    expect((await del(`/projects/${project}`)).status).toBeLessThan(300);
    expect(await rowsFor(inProject)).toEqual([0, 0]);
    expect(await rowsFor(inOrg)).toEqual([1, 1]);

    expect((await del(`/organizations/${org}`)).status).toBeLessThan(300);
    expect(await rowsFor(inOrg)).toEqual([0, 0]);
    expect(await adminDb.aiAccess.count({ where: { organizationId: org } })).toBe(0);
  });
});
