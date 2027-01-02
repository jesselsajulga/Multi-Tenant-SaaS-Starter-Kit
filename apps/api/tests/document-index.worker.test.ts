import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SUITE_LOCK_TIMEOUT_MS, testDatabaseUrl, useIsolatedTestDatabase } from './isolated-db';

// Claims jobs table-wide, so it runs only on the verified isolated database, holding the suite lock.
const vector = (n = 0.1) => Array(1024).fill(n);

describe.skipIf(!testDatabaseUrl)('document index worker', { timeout: 30_000 }, () => {
  let worker: typeof import('../src/workers/document-index.worker');
  let voyage: typeof import('../src/ai/voyage');
  let extraction: typeof import('../src/ai/extract');
  let adminDb: typeof import('./admin-db').adminDb;
  let disconnect: () => Promise<void>;
  let release: (() => Promise<void>) | undefined;
  let org: string, project: string;

  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const embed = vi.fn(async (texts: string[]) => ({ embeddings: texts.map(() => vector()), totalTokens: texts.length * 3 }));
  const read = vi.fn(async () => Buffer.from('Refunds take 14 days.'));
  const run = (overrides: object = {}) => worker.processNextDocument({ embed, read, logger, ...overrides });

  const addFile = async (originalName = 'private-name.txt', data: object = {}) =>
    (await adminDb.file.create({
      data: {
        name: originalName, originalName, mimeType: 'text/plain', size: 21n, storageKey: `test/${randomUUID()}`,
        status: 'READY', organizationId: org, projectId: project, ...data,
      },
    })).id;
  const queue = async (...args: Parameters<typeof addFile>) => {
    const id = await addFile(...args);
    await worker.enqueueMissingDocuments();
    return id;
  };
  const row = (fileId: string) => adminDb.documentIndex.findUnique({ where: { fileId } });
  const chunks = (fileId: string) => adminDb.documentChunk.findMany({ where: { fileId }, orderBy: { ordinal: 'asc' } });
  const usage = () => adminDb.usageEvent.findMany({ where: { organizationId: org, metric: 'AI_TOKENS' } });
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

  beforeAll(async () => {
    release = await useIsolatedTestDatabase();
    worker = await import('../src/workers/document-index.worker');
    voyage = await import('../src/ai/voyage');
    extraction = await import('../src/ai/extract');
    ({ adminDb } = await import('./admin-db'));
    ({ disconnectDatabases: disconnect } = await import('../src/db'));
    await adminDb.documentIndex.deleteMany({});
    await adminDb.aiAccess.deleteMany({});
    org = (await adminDb.organization.create({ data: { name: 'Worker', aiAccess: { create: {} } } })).id;
    project = (await adminDb.project.create({ data: { name: 'P', organizationId: org } })).id;
  }, SUITE_LOCK_TIMEOUT_MS);

  afterEach(async () => {
    vi.clearAllMocks();
    await adminDb.file.deleteMany({ where: { organizationId: org } });
    await adminDb.usageEvent.deleteMany({ where: { organizationId: org } }).catch(() => {});
    await adminDb.aiAccess.update({ where: { organizationId: org }, data: { enabled: true } });
  });

  afterAll(async () => {
    await adminDb?.aiAccess.deleteMany({});
    await disconnect?.();
    await adminDb?.$disconnect();
    await release?.();
  });

  it('queues only ready, supported files of approved organizations, once', async () => {
    const good = [await addFile('A.PDF'), await addFile('b.markdown')];
    await addFile('photo.png');
    await addFile('pending.txt', { status: 'PENDING' });
    const other = await adminDb.organization.create({ data: { name: 'Not approved' } });
    const otherProject = await adminDb.project.create({ data: { name: 'P', organizationId: other.id } });
    const otherFile = await addFile('c.txt', { organizationId: other.id, projectId: otherProject.id });

    expect(await worker.enqueueMissingDocuments()).toBe(2);
    expect(await worker.enqueueMissingDocuments()).toBe(0);
    expect((await adminDb.documentIndex.findMany()).map((d) => d.fileId).sort()).toEqual(good.sort());
    await adminDb.file.delete({ where: { id: otherFile } });
  });

  it('indexes a file and records its tokens', async () => {
    const before = (await usage()).length;
    const id = await queue();
    expect(await run()).toBe('indexed');
    expect(await row(id)).toMatchObject({ status: 'READY', chunkCount: 1, embeddingModel: 'voyage-4', lockToken: null, failureCode: null });
    expect(await chunks(id)).toMatchObject([{ ordinal: 0, content: 'Refunds take 14 days.', organizationId: org }]);
    const events = await usage();
    expect(events.length).toBe(before + 1);
    expect(events.at(-1)!.quantity).toBe(3);
    expect(embed.mock.calls[0].slice(0, 2)).toEqual([['Refunds take 14 days.'], 'document']);
    expect(await run()).toBe('idle');
  });

  it('sends long documents in batches and keeps the order', async () => {
    const extract = async () => Array.from({ length: 130 }, (_, i) => ({ text: `page ${i}`, page: i + 1, heading: null }));
    const id = await queue();
    expect(await run({ extract })).toBe('indexed');
    expect(embed.mock.calls.map(([texts]) => texts.length)).toEqual([64, 64, 2]);
    const saved = await chunks(id);
    expect(saved.map((c) => c.content)).toEqual(Array.from({ length: 130 }, (_, i) => `page ${i}`));
  });

  it('replaces the chunks when a file is indexed again', async () => {
    const id = await queue();
    await run();
    await adminDb.documentIndex.update({ where: { fileId: id }, data: { status: 'PENDING' } });
    expect(await run({ read: async () => Buffer.from('New text') })).toBe('indexed');
    expect((await chunks(id)).map((c) => c.content)).toEqual(['New text']);
  });

  it('retries temporary failures later and gives up after the fifth', async () => {
    const id = await queue();
    const failing = { embed: async () => { throw new voyage.EmbeddingError('busy', true); } };
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await run(failing)).toBe('retry');
      const job = (await row(id))!;
      expect(job).toMatchObject({ status: 'PENDING', attempts: attempt, lockToken: null });
      expect(job.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
      expect(await run()).toBe('idle');
      await adminDb.documentIndex.update({ where: { fileId: id }, data: { nextAttemptAt: minutesAgo(1) } });
    }
    expect(await run(failing)).toBe('failed');
    expect(await row(id)).toMatchObject({ status: 'FAILED', failureCode: 'UNAVAILABLE', attempts: 5 });
    expect(await chunks(id)).toEqual([]);
  });

  it('fails at once when trying again would not help', async () => {
    const cases: [string, object, object][] = [
      ['NO_TEXT', {}, { extract: async () => { throw new extraction.DocumentError('NO_TEXT'); } }],
      ['TOO_LARGE', { size: 20n * 1024n * 1024n + 1n }, {}],
      ['TOO_MUCH_TEXT', {}, { extract: async () => Array.from({ length: 2001 }, () => ({ text: 'x', page: 1, heading: null })) }],
      ['UNAVAILABLE', {}, { embed: async () => { throw new voyage.EmbeddingError('refused', false); } }],
    ];
    for (const [code, data, overrides] of cases) {
      const id = await queue('a.txt', data);
      expect(await run(overrides)).toBe('failed');
      expect(await row(id)).toMatchObject({ status: 'FAILED', failureCode: code, attempts: 1 });
    }
    expect(read).toHaveBeenCalledTimes(3); // the oversized file is not downloaded
  });

  it('never gives one file to two workers', async () => {
    await queue();
    expect((await Promise.all([run(), run()])).sort()).toEqual(['idle', 'indexed']);
  });

  it('takes over a job whose worker died, but not one still in its time limit', async () => {
    const id = await queue();
    const lock = (minutes: number, attempts = 1) => adminDb.documentIndex.update({
      where: { fileId: id }, data: { status: 'PROCESSING', lockedAt: minutesAgo(minutes), lockToken: randomUUID(), attempts },
    });
    await lock(19);
    expect(await run()).toBe('idle');
    await lock(21);
    expect(await run()).toBe('indexed');
    // A file that keeps killing its worker is not tried for ever.
    await lock(21, 5);
    expect(await run()).toBe('failed');
  });

  it('saves no text when it lost the job or the file was deleted midway, but counts the tokens', async () => {
    const before = (await usage()).length;
    const id = await queue();
    const during = (change: () => Promise<unknown>) => ({
      embed: async (texts: string[]) => { await change(); return { embeddings: texts.map(() => vector()), totalTokens: 1 }; },
    });
    expect(await run(during(() => adminDb.documentIndex.update({ where: { fileId: id }, data: { lockToken: 'other' } })))).toBe('lost');
    expect(await chunks(id)).toEqual([]);
    await adminDb.documentIndex.update({ where: { fileId: id }, data: { status: 'PENDING' } });
    expect(await run(during(() => adminDb.file.delete({ where: { id } })))).toBe('lost');
    expect((await usage()).length).toBe(before + 2);
  });

  it('counts the tokens of a run that failed partway', async () => {
    const before = (await usage()).length;
    await queue();
    const extract = async () => Array.from({ length: 65 }, (_, i) => ({ text: `page ${i}`, page: i + 1, heading: null }));
    const failsSecond = async (texts: string[]) => {
      if (texts.length < 64) throw new voyage.EmbeddingError('busy', true);
      return embed(texts);
    };
    expect(await run({ extract, embed: failsSecond })).toBe('retry');
    const events = await usage();
    expect(events.length).toBe(before + 1);
    expect(events.at(-1)!.quantity).toBe(64 * 3);
  });

  it('stops sending text when access is withdrawn midway, without using an attempt', async () => {
    const id = await queue();
    const extract = async () => Array.from({ length: 65 }, (_, i) => ({ text: `page ${i}`, page: i + 1, heading: null }));
    const withdraws = vi.fn(async (texts: string[]) => {
      await adminDb.aiAccess.update({ where: { organizationId: org }, data: { enabled: false } });
      return embed(texts);
    });
    expect(await run({ extract, embed: withdraws })).toBe('retry');
    expect(withdraws).toHaveBeenCalledTimes(1);
    expect(await row(id)).toMatchObject({ status: 'PENDING', attempts: 0, lockToken: null });
    expect(await chunks(id)).toEqual([]);
  });

  it('does not wait for files that are being deleted when it queues', async () => {
    const [busy, free] = [await addFile(), await addFile()];
    await adminDb.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS "locked" FROM "File" WHERE "id" = ${busy} FOR UPDATE`;
      const result = await Promise.race([worker.enqueueMissingDocuments(), new Promise((r) => setTimeout(() => r('blocked'), 2000))]);
      expect(result).toBe(1);
    }, { timeout: 10_000 });
    expect(await row(free)).not.toBeNull();
  });

  it('leaves the files of an organization whose access was withdrawn', async () => {
    const id = await queue();
    await adminDb.aiAccess.update({ where: { organizationId: org }, data: { enabled: false } });
    expect(await run()).toBe('idle');
    expect((await row(id))!.status).toBe('PENDING');
  });

  it('gives the job back, without using an attempt, when it is stopped', async () => {
    const id = await queue();
    const controller = new AbortController();
    const stopped = run({ signal: controller.signal, embed: async () => { controller.abort(); throw new Error('aborted'); } });
    expect(await stopped).toBe('retry');
    expect(await row(id)).toMatchObject({ status: 'PENDING', attempts: 0, lockToken: null });
  });

  it('works through the queue on its own and stops cleanly', async () => {
    const ids = [await addFile(), await addFile()];
    const loop = worker.startDocumentWorker({ intervalMs: 50, logger, embed, read });
    await vi.waitFor(async () => {
      for (const id of ids) expect((await row(id))?.status).toBe('READY');
    }, { timeout: 15_000, interval: 100 });
    await loop.stop();
    const late = await addFile();
    await new Promise((r) => setTimeout(r, 200));
    expect(await row(late)).toBeNull();
  });

  it('logs no file names, text or provider messages', async () => {
    await queue();
    await run();
    await queue('private-name.pdf');
    await run({ extract: async () => { throw new Error('Refunds take 14 days.'); } });
    const logged = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    expect(logger.info).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
    expect(logged).not.toMatch(/private-name|Refunds/);
  });
});
