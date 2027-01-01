import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { searchDocuments } from '../src/ai/search';
import { embed, EmbeddingError } from '../src/ai/voyage';
import { adminDb } from './admin-db';
import { createTestUser, createTestOrg } from './test-utils';

vi.mock('../src/ai/voyage', async (original) => ({
  ...(await original<typeof import('../src/ai/voyage')>()),
  embed: vi.fn(),
}));

// A unit vector along one axis: the same axis is a perfect match, another axis is unrelated.
// `off` turns it away from the axis: the larger, the worse the match.
const axis = (i: number, off = 0) => Array.from({ length: 1024 }, (_, j) => (i === j ? 1 : j === 1023 ? off : 0));
const queryMeans = (i: number) => vi.mocked(embed).mockResolvedValue({ embeddings: [axis(i)], totalTokens: 4 });

describe('document search', () => {
  let app: FastifyInstance;
  let owner: string[], colleague: string[], outsider: string[];
  let orgA: string, orgB: string, projectA: string, projectB: string;

  const addFile = async (org: string, project: string, name: string, passages: [string, number, number?][], data: object = {}) => {
    const file = await adminDb.file.create({
      data: {
        name, originalName: name, mimeType: 'text/plain', size: 1n, storageKey: `test/${randomUUID()}`,
        status: 'READY', organizationId: org, projectId: project,
        documentIndex: { create: { status: 'READY', ...data } },
      },
    });
    for (const [ordinal, [content, direction, off]] of passages.entries()) {
      await adminDb.$executeRaw`
        INSERT INTO "DocumentChunk" ("id", "organizationId", "fileId", "ordinal", "page", "content", "embedding")
        VALUES (${randomUUID()}, ${org}, ${file.id}, ${ordinal}, ${ordinal + 1}, ${content}, ${JSON.stringify(axis(direction, off))}::vector)`;
    }
    return file.id;
  };
  const search = (query: unknown, cookies = owner, org = orgA, on = app) =>
    request(on.server).post(`/organizations/${org}/search`).set('Cookie', cookies).send({ query });
  const contents = (results: { content: string }[]) => results.map((r) => r.content);

  beforeAll(async () => {
    vi.stubEnv('AI_ENABLED', 'true');
    app = buildApp();
    // Listening, because supertest otherwise opens and closes the server around each parallel request.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const users = await Promise.all(['search-owner', 'search-colleague', 'search-outsider'].map((name) => createTestUser(app, name)));
    [owner, colleague, outsider] = users.map((u) => u.cookies);
    orgA = (await createTestOrg(app, owner, 'Search A')).organization.id;
    orgB = (await createTestOrg(app, outsider, 'Search B')).organization.id;
    await adminDb.organizationMember.create({ data: { organizationId: orgA, userId: users[1].userId, role: 'MEMBER' } });
    await adminDb.aiAccess.createMany({ data: [{ organizationId: orgA }, { organizationId: orgB }] });
    projectA = (await adminDb.project.create({ data: { name: 'Support', organizationId: orgA } })).id;
    projectB = (await adminDb.project.create({ data: { name: 'Support', organizationId: orgB } })).id;
    await addFile(orgA, projectA, 'refunds.txt', [['Refunds are issued within 14 days of A.', 1], ['Shipping takes a week.', 2]]);
    await addFile(orgA, projectA, 'other.txt', [['Our office closes at noon.', 1], ['A refund needs a receipt.', 3]]);
    await addFile(orgB, projectB, 'refunds.txt', [['Refunds are issued within 14 days of B.', 1]]);
  });
  beforeEach(() => {
    vi.mocked(embed).mockReset();
    queryMeans(1);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await adminDb.aiAccess.deleteMany({ where: { organizationId: { in: [orgA, orgB] } } });
    await app.close();
    await adminDb.$disconnect();
  });

  it.each(['hybrid', 'vector', 'keyword'] as const)('never returns another workspace\'s passages (%s)', async (mode) => {
    const a = contents((await searchDocuments(orgA, 'refunds within 14 days', mode)).results);
    const b = contents((await searchDocuments(orgB, 'refunds within 14 days', mode)).results);
    expect(a).toContain('Refunds are issued within 14 days of A.');
    expect(a.join()).not.toContain('of B.');
    expect(b).toEqual(['Refunds are issued within 14 days of B.']);
  });

  it('ranks a passage both methods found above the favorite of each', async () => {
    const id = await addFile(orgA, projectA, 'zoo.txt', [
      ['Tall animals of the savanna.', 5],
      ['A giraffe eats leaves.', 5, 0.1],
      ['Giraffe, giraffe, giraffe.', 7],
      // Push the keyword favorite out of the 20 nearest by meaning.
      ...Array.from({ length: 20 }, (_, i): [string, number, number] => [`Filler ${i}`, 5, 1 + i / 10]),
    ]);
    queryMeans(5);
    const res = await search('giraffe');
    await adminDb.file.delete({ where: { id } });
    expect(res.status).toBe(200);
    expect(res.body.keywordOnly).toBe(false);
    expect(res.body.results[0]).toEqual({
      fileId: id, fileName: 'zoo.txt', projectId: projectA, projectName: 'Support',
      page: 2, heading: null, content: 'A giraffe eats leaves.',
    });
    expect(contents(res.body.results).slice(1, 3).sort()).toEqual(['Giraffe, giraffe, giraffe.', 'Tall animals of the savanna.']);
    expect(embed).toHaveBeenCalledWith(['giraffe'], 'query', expect.objectContaining({ timeoutMs: 5000 }));
  });

  it('finds other word forms of any word in the question', async () => {
    const { results } = await searchDocuments(orgA, 'how long do refunds take', 'keyword');
    expect(contents(results)).toEqual(expect.arrayContaining(['Refunds are issued within 14 days of A.', 'A refund needs a receipt.']));
    expect(contents(results)).not.toContain('Our office closes at noon.');
  });

  it('returns at most 10 passages', async () => {
    const id = await addFile(orgA, projectA, 'many.txt', Array.from({ length: 15 }, (_, i) => [`zebra ${i}`, 9]));
    queryMeans(9);
    expect((await search('zebra')).body.results).toHaveLength(10);
    await adminDb.file.delete({ where: { id } });
  });

  it.each(['what is the?', '!!!', "'; DROP TABLE x --", 'a & b | !c:*', 'nul \u0000 \ud800 here'])('accepts %j', async (query) => {
    expect((await search(query)).status).toBe(200);
  });

  it('falls back to keywords when Voyage is unavailable', async () => {
    const warn = vi.spyOn(app.log, 'warn');
    vi.mocked(embed).mockRejectedValue(new EmbeddingError('down', true));
    const res = await search('private refunds question');
    expect(res.status).toBe(200);
    expect(res.body.keywordOnly).toBe(true);
    expect(contents(res.body.results)).toContain('A refund needs a receipt.');
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  it.each([[''], ['   '], ['\u0000'], ['x'.repeat(501)], [undefined], [5]])('refuses the query %j', async (query) => {
    expect((await search(query)).status).toBe(400);
    expect(embed).not.toHaveBeenCalled();
  });

  it('refuses people and workspaces without access, before paying for a search', async () => {
    expect((await search('refunds', [])).status).toBe(401);
    expect((await search('refunds', outsider)).status).toBe(403);
    expect((await search('refunds', owner, 'not-an-id')).status).toBe(400);
    await adminDb.aiAccess.update({ where: { organizationId: orgA }, data: { enabled: false } });
    const res = await search('refunds');
    await adminDb.aiAccess.update({ where: { organizationId: orgA }, data: { enabled: true } });
    expect([res.status, res.body.code]).toEqual([403, 'AI_NOT_ENABLED']);
    expect(embed).not.toHaveBeenCalled();
  });

  it('records the tokens of a search', async () => {
    const total = async () => (await adminDb.usageEvent.aggregate({ where: { organizationId: orgA, metric: 'AI_TOKENS' }, _sum: { quantity: true } }))._sum.quantity ?? 0;
    const before = await total();
    await search('refunds');
    expect(await total()).toBe(before + 4);
  });

  it('allows each user 30 searches a minute, whatever their address', async () => {
    const limited = buildApp({ rateLimiting: true });
    await limited.listen({ port: 0, host: '127.0.0.1' });
    const statuses = await Promise.all(Array.from({ length: 31 }, () => search('refunds', owner, orgA, limited).then((r) => r.status)));
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
    expect((await search('refunds', colleague, orgA, limited)).status).toBe(200);
    await limited.close();
  });

  describe('file status', () => {
    const list = async () =>
      (await request(app.server).get(`/projects/${projectA}/files`).set('Cookie', owner).set('x-organization-id', orgA)).body.files;
    const reindex = (fileId: string, cookies = owner, org = orgA, project = projectA) =>
      request(app.server).post(`/projects/${project}/files/${fileId}/reindex`).set('Cookie', cookies).set('x-organization-id', org);

    it('tells whether each file is searchable', async () => {
      const failed = await addFile(orgA, projectA, 'scan.pdf', [], { status: 'FAILED', failureCode: 'NO_TEXT' });
      const files = await list();
      expect(files.find((f: any) => f.id === failed).index).toEqual({ status: 'FAILED', failureCode: 'NO_TEXT' });
      expect(files.find((f: any) => f.name === 'refunds.txt').index).toEqual({ status: 'READY', failureCode: null });
      const plain = await adminDb.file.create({ data: { name: 'p.png', originalName: 'p.png', mimeType: 'image/png', size: 1n, storageKey: randomUUID(), status: 'READY', organizationId: orgA, projectId: projectA } });
      expect((await list()).find((f: any) => f.id === plain.id).index).toBeNull();
      vi.stubEnv('AI_ENABLED', '');
      expect((await list()).every((f: any) => f.index === null)).toBe(true);
      vi.stubEnv('AI_ENABLED', 'true');
    });

    it('limits retries, which are paid for, to 10 a minute for each user', async () => {
      const id = await addFile(orgA, projectA, 'again.pdf', []);
      const limited = buildApp({ rateLimiting: true });
      await limited.listen({ port: 0, host: '127.0.0.1' });
      const statuses = await Promise.all(Array.from({ length: 11 }, () =>
        request(limited.server).post(`/projects/${projectA}/files/${id}/reindex`).set('Cookie', owner).set('x-organization-id', orgA).then((r) => r.status)));
      await limited.close();
      expect(statuses.sort()).toEqual([...Array(10).fill(409), 429]);
    });

    it('lets any member retry a failed file, and nothing else', async () => {
      const id = await addFile(orgA, projectA, 'retry.pdf', [], { status: 'FAILED', failureCode: 'UNAVAILABLE', attempts: 5 });
      expect((await reindex(id, outsider, orgB, projectB)).status).toBe(404);
      expect((await reindex(id, [])).status).toBe(401);
      expect((await reindex('not-an-id')).status).toBe(400);
      expect((await reindex(id, colleague)).status).toBe(200);
      expect(await adminDb.documentIndex.findUnique({ where: { fileId: id } })).toMatchObject({ status: 'PENDING', attempts: 0, failureCode: null });
      expect((await reindex(id)).status).toBe(409);
      vi.stubEnv('AI_ENABLED', '');
      expect((await reindex(id)).body.code).toBe('AI_NOT_ENABLED');
      vi.stubEnv('AI_ENABLED', 'true');
    });
  });
});
