import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { buildApp } from '../src/app';
import { FastifyInstance } from 'fastify';
import { createTestUser, createTestOrg } from './test-utils';
import { prisma } from '../src/db';
import { adminDb } from './admin-db';
import { storageBucket } from '../src/storage/client';

describe('Projects API', () => {
  let app: FastifyInstance;
  let ownerCookies: string[];
  let orgId: string;
  let projectId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();

    const owner = await createTestUser(app, 'proj-owner');
    ownerCookies = owner.cookies;

    const org = await createTestOrg(app, ownerCookies, 'Project Org');
    orgId = org.organization.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('should create a new project', async () => {
    const response = await request(app.server)
      .post('/projects')
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({ name: 'Alpha Project' });

    expect(response.status).toBe(201);
    expect(response.body.project.name).toBe('Alpha Project');
    expect(response.body.project.description).toBeNull();
    projectId = response.body.project.id;
  });

  it('should create a project with a description', async () => {
    const response = await request(app.server)
      .post('/projects')
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({
        name: 'Project With Description',
        description: 'A project for testing descriptions',
      });

    expect(response.status).toBe(201);
    expect(response.body.project.name).toBe('Project With Description');
    expect(response.body.project.description).toBe(
      'A project for testing descriptions'
    );

    await request(app.server)
      .delete(`/projects/${response.body.project.id}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .expect(200);
  });

  it('should list projects for the organization', async () => {
    const response = await request(app.server)
      .get(`/projects`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId);

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.projects)).toBe(true);
    expect(response.body.projects.length).toBeGreaterThanOrEqual(1);
    expect(response.body.projects[0].id).toBe(projectId);
  });

  it('should get a single project', async () => {
    const response = await request(app.server)
      .get(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId);

    expect(response.status).toBe(200);
    expect(response.body.project.id).toBe(projectId);
  });

  it('should update a project', async () => {
    const response = await request(app.server)
      .put(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({ name: 'Alpha Project Renamed' });

    expect(response.status).toBe(200);
    expect(response.body.project.name).toBe('Alpha Project Renamed');
  });

  it('should update only the project description', async () => {
    const response = await request(app.server)
      .put(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({
        description: 'Updated project description',
      });

    expect(response.status).toBe(200);
    expect(response.body.project.name).toBe('Alpha Project Renamed');
    expect(response.body.project.description).toBe(
      'Updated project description'
    );
  });

  it('should clear the project description using null', async () => {
    const response = await request(app.server)
      .put(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({
        description: null,
      });

    expect(response.status).toBe(200);
    expect(response.body.project.description).toBeNull();
  });

  it('should reject an update with no fields', async () => {
    const response = await request(app.server)
      .put(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({});

    expect(response.status).toBe(400);
  });

  it('should delete a project and queue its files for storage cleanup', async () => {
    const storageKey = `${orgId}/${projectId}/test-file`;

    // Create a file record before deleting the project.
    await adminDb.file.create({
      data: {
        name: 'test-file.txt',
        originalName: 'test-file.txt',
        mimeType: 'text/plain',
        size: 1024n,
        storageKey,
        organizationId: orgId,
        projectId,
        status: 'READY',
      },
    });

    const response = await request(app.server)
      .delete(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId);

    expect(response.status).toBe(200);
    expect(response.body.message).toBe('Project deleted');

    // Verify project deletion.
    const getRes = await request(app.server)
      .get(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId);

    expect(getRes.status).toBe(404);

    // Verify file metadata was removed by the project cascade.
    const deletedFile = await prisma.file.findUnique({
      where: { storageKey },
    });

    expect(deletedFile).toBeNull();

    // Verify the cleanup job survived the project deletion.
    const cleanupJob = await prisma.storageCleanupJob.findUnique({
      where: { storageKey },
    });

    expect(cleanupJob).not.toBeNull();
    expect(cleanupJob?.bucket).toBe(storageBucket);
    expect(cleanupJob?.organizationId).toBe(orgId);
    expect(cleanupJob?.projectId).toBe(projectId);
    expect(cleanupJob?.status).toBe('PENDING');

    // Verify the deletion audit event.
    const auditLog = await prisma.auditLog.findFirst({
      where: {
        organizationId: orgId,
        action: 'PROJECT_DELETED',
        resourceId: projectId,
      },
    });

    expect(auditLog).not.toBeNull();
    expect(auditLog?.metadata).toMatchObject({
      name: 'Alpha Project Renamed',
      fileCount: 1,
    });
  });

  it('should reject descriptions longer than 500 characters', async () => {
    const response = await request(app.server)
      .post('/projects')
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({
        name: 'Invalid Project',
        description: 'A'.repeat(501),
      });

    expect(response.status).toBe(400);
  });
});

describe('Project owner-only actions', () => {
  let app: FastifyInstance;
  let ownerCookies: string[];
  let memberCookies: string[];
  let orgId: string;
  let projectId: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();

    const owner = await createTestUser(app, 'proj-role-owner');
    ownerCookies = owner.cookies;
    const org = await createTestOrg(app, ownerCookies, 'Project Role Org');
    orgId = org.organization.id;

    const member = await createTestUser(app, 'proj-role-member');
    memberCookies = member.cookies;
    await prisma.organizationMember.create({
      data: { organizationId: orgId, userId: member.userId, role: 'MEMBER' },
    });

    const project = await request(app.server)
      .post('/projects')
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId)
      .send({ name: 'Owner Project' });
    projectId = project.body.project.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('member cannot update a project', async () => {
    const response = await request(app.server)
      .put(`/projects/${projectId}`)
      .set('Cookie', memberCookies)
      .set('x-organization-id', orgId)
      .send({ name: 'Renamed by member' });

    expect(response.status).toBe(403);

    const check = await request(app.server)
      .get(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId);
    expect(check.body.project.name).toBe('Owner Project');
  });

  it('member cannot delete a project', async () => {
    const response = await request(app.server)
      .delete(`/projects/${projectId}`)
      .set('Cookie', memberCookies)
      .set('x-organization-id', orgId);

    expect(response.status).toBe(403);

    const check = await request(app.server)
      .get(`/projects/${projectId}`)
      .set('Cookie', ownerCookies)
      .set('x-organization-id', orgId);
    expect(check.status).toBe(200);
  });

  it('member can still create and view projects', async () => {
    const created = await request(app.server)
      .post('/projects')
      .set('Cookie', memberCookies)
      .set('x-organization-id', orgId)
      .send({ name: 'Member Project' });
    expect(created.status).toBe(201);

    const list = await request(app.server)
      .get('/projects')
      .set('Cookie', memberCookies)
      .set('x-organization-id', orgId);
    expect(list.status).toBe(200);
  });
});
