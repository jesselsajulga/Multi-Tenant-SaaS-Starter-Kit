import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { assertAiConfigured } from '../src/ai/access';
import { adminDb } from './admin-db';
import { createTestUser, createTestOrg } from './test-utils';

describe('AI access', () => {
  let app: FastifyInstance;
  let owner: string[], outsider: string[];
  let org: string;
  const get = (cookies: string[] = owner) =>
    request(app.server).get(`/organizations/${org}/ai`).set('Cookie', cookies);
  const setAccess = (enabled: boolean) =>
    adminDb.aiAccess.upsert({ where: { organizationId: org }, create: { organizationId: org, enabled }, update: { enabled } });

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    owner = (await createTestUser(app, 'ai-owner')).cookies;
    outsider = (await createTestUser(app, 'ai-outsider')).cookies;
    org = (await createTestOrg(app, owner, 'AI access')).organization.id;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await adminDb.aiAccess.deleteMany({ where: { organizationId: org } });
  });
  afterAll(async () => {
    await app.close();
    await adminDb.$disconnect();
  });

  it('is enabled for an approved organization while AI is on', async () => {
    vi.stubEnv('AI_ENABLED', 'true');
    await setAccess(true);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true });
  });

  it.each([
    ['the organization was never approved', 'true', null],
    ['its approval was withdrawn', 'true', false],
    ['AI is off for the whole site', '', true],
    ['the site setting is not exactly "true"', '1', true],
  ])('is not enabled when %s', async (_case, site, approved) => {
    vi.stubEnv('AI_ENABLED', site);
    if (approved !== null) await setAccess(approved);
    expect((await get()).body).toEqual({ enabled: false });
  });

  it('refuses signed-out requests and non-members', async () => {
    expect((await get([])).status).toBe(401);
    expect((await get(outsider)).status).toBe(403);
  });

  it('needs a Voyage key only when AI is on', () => {
    vi.stubEnv('VOYAGE_API_KEY', '');
    vi.stubEnv('AI_ENABLED', '');
    expect(assertAiConfigured).not.toThrow();
    vi.stubEnv('AI_ENABLED', 'true');
    expect(assertAiConfigured).toThrow('VOYAGE_API_KEY');
    vi.stubEnv('VOYAGE_API_KEY', 'k');
    expect(assertAiConfigured).not.toThrow();
  });

  describe('operator script', { timeout: 60_000 }, () => {
    const database = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    const run = (...args: string[]) => {
      const r = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/ai-access.ts', ...args], { encoding: 'utf8', timeout: 25_000 });
      return { code: r.status, output: r.stdout + r.stderr };
    };
    const row = () => adminDb.aiAccess.findUnique({ where: { organizationId: org } });

    it('approves (twice is fine) and withdraws', async () => {
      const args = ['--database', database, '--organization', org];
      expect(run(...args, '--enable')).toMatchObject({ code: 0, output: expect.stringContaining('AI access') });
      expect(run(...args, '--enable').code).toBe(0);
      expect((await row())?.enabled).toBe(true);
      expect(run(...args, '--disable').code).toBe(0);
      expect((await row())?.enabled).toBe(false);
    });

    it('refuses a wrong database, unknown organization or unclear action', async () => {
      const id = ['--organization', org];
      expect(run('--database', 'some_other_db', ...id, '--enable')).toMatchObject({ code: 1, output: expect.stringMatching(/connected to/) });
      expect(run('--database', database, '--organization', randomUUID(), '--enable')).toMatchObject({ code: 1, output: expect.stringMatching(/No workspace/) });
      expect(run('--database', database, ...id)).toMatchObject({ code: 1, output: expect.stringMatching(/Usage/) });
      expect(run('--database', database, ...id, '--enable', '--disable')).toMatchObject({ code: 1, output: expect.stringMatching(/Usage/) });
      expect(await row()).toBeNull();
    });
  });
});
