import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { embed, EmbeddingError } from '../src/ai/voyage';
import { safeErrorSummary } from '../src/storage/safe-error';

const KEY = 'pa-secret-key';
const vector = (n: number, length = 1024) => Array(length).fill(n);

describe('Voyage client', () => {
  let server: Server;
  let received: { headers: any; body: any; url?: string };
  let answer: { status: number; body?: unknown; hang?: boolean };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let text = '';
      req.on('data', (d) => (text += d));
      req.on('end', () => {
        received = { headers: req.headers, body: JSON.parse(text), url: req.url };
        if (answer.hang) return;
        res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body ?? {}));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });
  beforeEach(() => {
    vi.stubEnv('VOYAGE_API_KEY', KEY);
    vi.stubEnv('VOYAGE_API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
  });

  const failure = async (timeoutMs = 2000) => {
    const error = await embed(['private text'], 'document', { timeoutMs }).catch((e) => e);
    expect(error).toBeInstanceOf(EmbeddingError);
    expect(JSON.stringify([error.message, safeErrorSummary(error), String(error.cause ?? '')])).not.toMatch(/private text|pa-secret|provider says/);
    return error as EmbeddingError;
  };

  it('asks for voyage-4 vectors and returns them in input order', async () => {
    answer = { status: 200, body: { data: [{ index: 1, embedding: vector(2) }, { index: 0, embedding: vector(1) }], usage: { total_tokens: 7 } } };
    const result = await embed(['a', 'b'], 'query', { timeoutMs: 2000 });
    expect(result.embeddings.map((e) => e[0])).toEqual([1, 2]);
    expect(result.totalTokens).toBe(7);
    expect(received.url).toBe('/v1/embeddings');
    expect(received.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(received.body).toEqual({ model: 'voyage-4', input: ['a', 'b'], input_type: 'query', output_dimension: 1024, truncation: false });
  });

  it.each([[429, true], [500, true], [503, true], [401, true], [403, true], [400, false], [413, false]])('status %i: retryable %s', async (status, retryable) => {
    answer = { status, body: { detail: 'provider says: private text' } };
    expect((await failure()).retryable).toBe(retryable);
  });

  it('retries after a timeout', async () => {
    answer = { status: 200, hang: true };
    expect((await failure(100)).retryable).toBe(true);
  });

  it.each([
    ['too few vectors', { data: [], usage: { total_tokens: 1 } }],
    ['a vector of the wrong size', { data: [{ index: 0, embedding: vector(1, 512) }], usage: { total_tokens: 1 } }],
    ['a value that is not a number', { data: [{ index: 0, embedding: [...vector(1, 1023), null] }], usage: { total_tokens: 1 } }],
    ['no token count', { data: [{ index: 0, embedding: vector(1) }] }],
  ])('rejects %s', async (_case, body) => {
    answer = { status: 200, body };
    expect((await failure()).retryable).toBe(true);
  });
});
