import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { s3Client } from '../src/storage/client';
import { ObjectTooLargeError, readStoredObject } from '../src/storage/service';

const respondWith = (Body: Readable) => vi.spyOn(s3Client, 'send').mockResolvedValue({ Body } as never);

describe('readStoredObject', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns an object of exactly the allowed size', async () => {
    respondWith(Readable.from([Buffer.from('ab'), Buffer.from('cd')]));
    expect((await readStoredObject('k', 4)).toString()).toBe('abcd');
  });

  it('stops reading an object that is larger than allowed', async () => {
    const body = Readable.from(Array.from({ length: 1000 }, () => Buffer.from('abc')));
    respondWith(body);
    await expect(readStoredObject('k', 4)).rejects.toBeInstanceOf(ObjectTooLargeError);
    expect(body.destroyed).toBe(true);
  });

  it('stops a download that stalls after it started', async () => {
    const body = new Readable({ read() {} });
    body.push(Buffer.from('a'));
    respondWith(body);
    await expect(readStoredObject('k', 4, AbortSignal.timeout(50))).rejects.toThrow('Download was stopped');
  });
});
