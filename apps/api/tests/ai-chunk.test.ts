import { describe, it, expect } from 'vitest';
import { chunkSections } from '../src/ai/chunk';

const section = (text: string, page: number | null = null, heading: string | null = null) => ({ text, page, heading });
const words = (count: number) => Array.from({ length: count }, (_, i) => `w${i}`);

// Every chunk must start at or before the end of the previous one, and the last must reach the end.
function expectNothingLost(text: string, chunks: { content: string }[]) {
  let end = 0;
  for (const { content } of chunks) {
    const start = text.indexOf(content, Math.max(0, end - 300));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(text.slice(end, Math.max(end, start)).trim()).toBe('');
    expect(end - start).toBeLessThanOrEqual(200);
    end = start + content.length;
  }
  expect(text.slice(end).trim()).toBe('');
}

describe('chunkSections', () => {
  it('keeps a short section as one passage with its page and heading', () => {
    expect(chunkSections([section(' Refunds take 14 days.\n', 3, 'Returns')])).toEqual([
      { ordinal: 0, page: 3, heading: 'Returns', content: 'Refunds take 14 days.' },
    ]);
  });

  it('splits long text into overlapping passages without losing words', () => {
    const text = words(3000).join(' ');
    const chunks = chunkSections([section(text)]);
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
    for (const { content } of chunks) expect(content.length).toBeLessThanOrEqual(2000);
    expectNothingLost(text, chunks);
    // Whole words at both ends, and a real overlap.
    for (const { content } of chunks) expect(content).toMatch(/^w\d+ .* w\d+$/s);
    const last = chunks[0].content.split(' ').at(-1)!;
    expect(chunks[1].content.split(' ')).toContain(last);
  });

  it('prefers to cut at a paragraph break', () => {
    const first = 'a'.repeat(700) + ' ' + 'b'.repeat(700);
    const chunks = chunkSections([section(`${first}\n\n${'c'.repeat(1500)}`)]);
    expect(chunks[0].content).toBe(first);
  });

  it('never puts two pages in one passage', () => {
    const chunks = chunkSections([section('page one', 1), section('page two', 2)]);
    expect(chunks.map((c) => [c.ordinal, c.page, c.content])).toEqual([[0, 1, 'page one'], [1, 2, 'page two']]);
  });

  it('splits a paragraph that has no breaks at all', () => {
    const text = Array.from({ length: 50_000 }, (_, i) => String.fromCharCode(0x4e00 + (i % 5000))).join('');
    const chunks = chunkSections([section(text)]);
    for (const { content } of chunks) expect(content.length).toBeLessThanOrEqual(2000);
    expectNothingLost(text, chunks);
  });

  it('never cuts an emoji in half', () => {
    for (const offset of ['', 'x']) {
      for (const { content } of chunkSections([section(offset + '😀'.repeat(3000))])) {
        expect(content.isWellFormed()).toBe(true);
      }
    }
  });

  it('gives no passages for blank sections', () => {
    expect(chunkSections([section(' \n\t'), section('')])).toEqual([]);
  });
});
