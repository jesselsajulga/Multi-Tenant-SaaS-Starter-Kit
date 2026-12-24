import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { prisma } from '../src/db';
import { adminDb } from './admin-db';
import { notifyActivity } from '../src/notifications/service';
import { deleteStoredObject } from '../src/storage/service';
import { createTestUser, createTestOrg } from './test-utils';

vi.mock('../src/storage/service', () => ({
  createUploadUrl: vi.fn().mockResolvedValue('http://localhost:9000/test-upload'),
  getStoredObjectMetadata: vi.fn().mockResolvedValue({ size: 10, contentType: 'text/plain' }),
  createDownloadUrl: vi.fn().mockResolvedValue('http://localhost:9000/test-download'),
  deleteStoredObject: vi.fn().mockResolvedValue(undefined),
}));

type User = Awaited<ReturnType<typeof createTestUser>>;

describe('Activity notifications', () => {
  let app: FastifyInstance;
  let owner: User;
  let ana: User;
  let ben: User;
  let outsider: User;
  let orgId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    owner = await createTestUser(app, 'activity-owner');
    ana = await createTestUser(app, 'activity-ana');
    ben = await createTestUser(app, 'activity-ben');
    outsider = await createTestUser(app, 'activity-outsider');
    orgId = (await createTestOrg(app, owner.cookies, 'Activity Org')).organization.id;
    await createTestOrg(app, outsider.cookies, 'Elsewhere');
    await prisma.organizationMember.createMany({
      data: [ana, ben].map((user) => ({ organizationId: orgId, userId: user.userId, role: 'MEMBER' as const })),
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const rows = (user: User, containerId: string) =>
    prisma.notification.findMany({
      where: { userId: user.userId, groupKey: { endsWith: containerId } },
      orderBy: { createdAt: 'asc' },
    });

  const project = async () =>
    (await adminDb.project.create({ data: { name: 'Website', organizationId: orgId } })).id;

  const upload = (projectId: string, itemName = 'plan.pdf', actor = ana) =>
    notifyActivity(app.log, {
      type: 'FILE_UPLOADED',
      organizationId: orgId,
      actor: { id: actor.userId, email: actor.email },
      itemName,
      projectId,
    });

  describe('notifyActivity', () => {
    it('tells every other member, not the person who acted or anyone outside', async () => {
      const projectId = await project();
      await upload(projectId);

      for (const user of [owner, ben]) {
        const [row, ...more] = await rows(user, projectId);
        expect(more).toEqual([]);
        expect(row).toMatchObject({
          type: 'FILE_UPLOADED',
          title: 'File uploaded',
          message: `${ana.email} uploaded "plan.pdf" to Website.`,
          itemCount: 1,
          readAt: null,
        });
      }
      expect(await rows(ana, projectId)).toEqual([]);
      expect(await rows(outsider, projectId)).toEqual([]);
    });

    it('twelve files finishing at once become one notification', async () => {
      const projectId = await project();
      await Promise.all(Array.from({ length: 12 }, (_, i) => upload(projectId, `file-${i}.txt`)));

      for (const user of [owner, ben]) {
        const found = await rows(user, projectId);
        expect(found).toHaveLength(1);
        expect(found[0].itemCount).toBe(12);
        expect(found[0].message).toBe(`${ana.email} uploaded 12 files to Website.`);
      }
    });

    it('counts every file for every member of a larger workspace', async () => {
      const org = await prisma.organization.create({ data: { name: 'Large Org' } });
      const people = Array.from({ length: 40 }, (_, i) => ({ id: randomUUID(), email: `large-${i}-${randomUUID()}@example.com` }));
      await prisma.user.createMany({ data: people });
      await prisma.organizationMember.createMany({
        data: people.map((person) => ({ organizationId: org.id, userId: person.id, role: 'MEMBER' as const })),
      });
      const { id: projectId } = await adminDb.project.create({ data: { name: 'Website', organizationId: org.id } });

      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          notifyActivity(app.log, {
            type: 'FILE_UPLOADED',
            organizationId: org.id,
            actor: people[0],
            itemName: `file-${i}.txt`,
            projectId,
          })
        )
      );

      const found = await prisma.notification.findMany({ where: { groupKey: { endsWith: projectId } } });
      expect(found).toHaveLength(39);
      expect(new Set(found.map((row) => row.itemCount))).toEqual(new Set([12]));
    });

    it('starts a new one once the earlier one was read or is older than 10 minutes', async () => {
      const projectId = await project();
      await upload(projectId);
      const [ownerRow] = await rows(owner, projectId);
      const [benRow] = await rows(ben, projectId);
      await prisma.notification.update({ where: { id: ownerRow.id }, data: { readAt: new Date() } });
      await prisma.notification.update({ where: { id: benRow.id }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });

      await upload(projectId, 'second.pdf');

      for (const user of [owner, ben]) {
        const found = await rows(user, projectId);
        expect(found.map((row) => row.itemCount)).toEqual([1, 1]);
        expect(found[1].message).toContain('"second.pdf"');
      }
    });

    it('keeps different people, places and actions apart', async () => {
      const projectId = await project();
      const other = await project();
      await upload(projectId);
      await upload(projectId, 'b.pdf', ben);
      await upload(other);
      await notifyActivity(app.log, {
        type: 'FILE_DELETED',
        organizationId: orgId,
        actor: { id: ana.userId, email: ana.email },
        itemName: 'plan.pdf',
        projectId,
      });

      expect((await rows(owner, projectId)).map((row) => row.message).sort()).toEqual([
        `${ana.email} deleted "plan.pdf" from Website.`,
        `${ana.email} uploaded "plan.pdf" to Website.`,
        `${ben.email} uploaded "b.pdf" to Website.`,
      ].sort());
      expect(await rows(owner, other)).toHaveLength(1);
    });

    it('never fails the action, and logs only a safe summary', async () => {
      const projectId = await project();
      const failure = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('password=hunter2'));
      const errors = vi.spyOn(app.log, 'error');

      await expect(upload(projectId)).resolves.toBeUndefined();

      expect(errors).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(errors.mock.calls)).not.toContain('hunter2');
      failure.mockRestore();
      errors.mockRestore();
    });
  });

  describe('through the API', () => {
    const call = (user: User, method: 'post' | 'delete', path: string, body?: object) =>
      request(app.server)[method](path).set('Cookie', user.cookies).set('x-organization-id', orgId).send(body);

    // What Ben was told about a project, oldest first.
    const told = async (projectId: string) => (await rows(ben, projectId)).map((row) => [row.type, row.itemCount]);

    async function startUpload(projectId: string, name: string, folderId: string | null = null) {
      const res = await call(ana, 'post', `/projects/${projectId}/files/upload-url`, {
        name, originalName: name, mimeType: 'text/plain', size: 10, folderId,
      });
      expect(res.status).toBe(201);
      return res.body.file.id as string;
    }
    const complete = (projectId: string, fileId: string) =>
      call(ana, 'post', `/projects/${projectId}/files/complete`, { fileId });
    async function createFolder(projectId: string, name: string) {
      const res = await call(ana, 'post', `/projects/${projectId}/folders`, { name });
      expect(res.status).toBe(201);
      return res.body.folder.id as string;
    }

    it('creating and deleting a project', async () => {
      const created = await call(owner, 'post', '/projects', { name: 'Launch' });
      expect(created.status).toBe(201);
      expect((await call(owner, 'delete', `/projects/${created.body.project.id}`)).status).toBe(200);

      const found = await rows(ben, orgId);
      expect(found.map((row) => row.type)).toEqual(['PROJECT_CREATED', 'PROJECT_DELETED']);
      expect(found[0].message).toMatch(/ created the project "Launch" in Activity Org.*\.$/);
      expect(found[1].message).toMatch(/ deleted the project "Launch" from Activity Org.*\.$/);
      expect(await rows(owner, orgId)).toEqual([]);
    });

    it('creating a folder, and deleting it with its files, is one notification each', async () => {
      const projectId = await project();
      const folderId = await createFolder(projectId, 'Designs');
      await adminDb.file.createMany({
        data: ['a', 'b'].map((name) => ({
          name, originalName: name, mimeType: 'text/plain', size: 10, status: 'READY' as const,
          storageKey: `activity-test/${folderId}/${name}`,
          organizationId: orgId, projectId, folderId, uploadedById: ana.userId,
        })),
      });

      const deleted = await call(ana, 'delete', `/projects/${projectId}/folders/${folderId}`);

      expect(deleted.body.fileCount).toBe(2);
      expect(await told(projectId)).toEqual([['FOLDER_CREATED', 1], ['FOLDER_DELETED', 1]]);
      expect((await rows(ben, projectId))[1].message).toBe(`${ana.email} deleted the folder "Designs" from Website.`);
    });

    it('a file counts once its upload is complete, and again when deleted', async () => {
      const projectId = await project();
      const fileId = await startUpload(projectId, 'plan.txt');
      expect(await told(projectId)).toEqual([]);

      expect((await complete(projectId, fileId)).status).toBe(200);
      expect(await told(projectId)).toEqual([['FILE_UPLOADED', 1]]);
      // Completing again changes nothing, so it says nothing.
      expect((await complete(projectId, fileId)).status).toBe(200);
      expect(await told(projectId)).toEqual([['FILE_UPLOADED', 1]]);

      expect((await call(ana, 'delete', `/projects/${projectId}/files/${fileId}`)).status).toBe(200);
      expect(await told(projectId)).toEqual([['FILE_UPLOADED', 1], ['FILE_DELETED', 1]]);
    });

    it('announces the deletion of a file whose upload completed while it was being deleted', async () => {
      const projectId = await project();
      const fileId = await startUpload(projectId, 'late.txt');
      vi.mocked(deleteStoredObject).mockImplementationOnce(async () => {
        await complete(projectId, fileId);
      });

      expect((await call(ana, 'delete', `/projects/${projectId}/files/${fileId}`)).status).toBe(200);

      expect(await told(projectId)).toEqual([['FILE_UPLOADED', 1], ['FILE_DELETED', 1]]);
    });

    it('two completions at once count one file', async () => {
      const projectId = await project();
      const fileId = await startUpload(projectId, 'race.txt');
      await Promise.all([complete(projectId, fileId), complete(projectId, fileId)]);
      expect(await told(projectId)).toEqual([['FILE_UPLOADED', 1]]);
    });

    it('an upload that never finished is not announced when deleted, nor is a missing file', async () => {
      const projectId = await project();
      const fileId = await startUpload(projectId, 'stuck.txt');

      expect((await call(ana, 'delete', `/projects/${projectId}/files/${fileId}`)).status).toBe(200);
      expect((await call(ana, 'delete', `/projects/${projectId}/files/${fileId}`)).status).toBe(404);

      expect(await told(projectId)).toEqual([]);
    });
  });
});
