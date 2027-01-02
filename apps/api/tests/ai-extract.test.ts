import { describe, it, expect, vi, afterEach } from 'vitest';
import { childEnv, documentKind, DocumentError, extractSections } from '../src/ai/extract';
import { docx, pdf } from './document-fixtures';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function failureCode(...args: Parameters<typeof extractSections>) {
  const error = await extractSections(...args).catch((e) => e);
  expect(error).toBeInstanceOf(DocumentError);
  return (error as DocumentError).code;
}

describe('documentKind', () => {
  it.each([
    ['REPORT.PDF', 'pdf'], ['a.b.docx', 'docx'], ['notes.md', 'markdown'], ['notes.Markdown', 'markdown'],
    ['log.txt', 'text'], ['photo.png', null], ['old.doc', null], ['pdf', null], ['x.pdf.exe', null],
  ])('%s is %s', (name, kind) => expect(documentKind(name)).toBe(kind));
});

describe('extractSections', { timeout: 30_000 }, () => {
  afterEach(() => vi.unstubAllEnvs());

  it('gives each PDF page its number', async () => {
    const sections = await extractSections('pdf', pdf(['Refunds take 14 days', 'Shipping is free']));
    expect(sections.map((s) => [s.page, s.text.trim()])).toEqual([[1, 'Refunds take 14 days'], [2, 'Shipping is free']]);
  });

  it('reads the text of a Word document', async () => {
    const [section, ...rest] = await extractSections('docx', await docx(['First paragraph', 'Second &amp; last']));
    expect(section.text).toMatch(/First paragraph\s+Second & last/);
    expect([section.page, section.heading, rest]).toEqual([null, null, []]);
  });

  it('splits Markdown at headings, but not at # inside a code fence', async () => {
    const text = '# Guide\n\n## Returns ##\nWithin 14 days.\n```sh\n# not a heading\n```\n## Shipping\nFree.';
    const sections = await extractSections('markdown', Buffer.from(text));
    expect(sections.map((s) => s.heading)).toEqual(['Returns', 'Shipping']);
    expect(sections[0].text).toContain('# not a heading');
  });

  it('keeps a Markdown file that has only headings', async () => {
    const sections = await extractSections('markdown', Buffer.from('# One\n## Two'));
    expect(sections.map((s) => s.text).join()).toContain('# One\n## Two');
  });

  it('removes characters Postgres cannot store', async () => {
    const [{ text }] = await extractSections('text', Buffer.from('before\0after \u{1F600}'));
    expect(text).toBe('beforeafter \u{1F600}');
    const [page] = await extractSections('pdf', pdf(['nul \\000 here']));
    expect(page.text).not.toContain('\0');
    expect(page.text.isWellFormed()).toBe(true);
  });

  it('reads UTF-16 and Windows-1252 text files', async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('café', 'utf16le')]);
    expect((await extractSections('text', utf16))[0].text).toBe('café');
    expect((await extractSections('text', Buffer.from('café', 'latin1')))[0].text).toBe('café');
  });

  it('names why a document cannot be used', async () => {
    expect(await failureCode('pdf', pdf(['', '']))).toBe('NO_TEXT');
    expect(await failureCode('text', Buffer.from(' \n'))).toBe('NO_TEXT');
    expect(await failureCode('pdf', pdf(['secret'], { locked: true }))).toBe('PASSWORD_PROTECTED');
    expect(await failureCode('pdf', PNG)).toBe('UNREADABLE');
    expect(await failureCode('docx', PNG)).toBe('UNREADABLE');
    expect(await failureCode('text', PNG)).toBe('UNREADABLE');
    expect(await failureCode('text', Buffer.alloc(1_000_001, 'a'))).toBe('TOO_MUCH_TEXT');
    expect((await extractSections('text', Buffer.alloc(1_000_000, 'a')))[0].text.length).toBe(1_000_000);
  });

  it('stops a parser that takes too long', async () => {
    const started = Date.now();
    expect(await failureCode('pdf', pdf(['x']), { timeoutMs: 1 })).toBe('UNREADABLE');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('shortens a huge heading, which is stored with every passage', async () => {
    const [section] = await extractSections('markdown', Buffer.from(`# ${'h'.repeat(5000)}\nbody`));
    expect(section.heading).toBe('h'.repeat(200));
    expect(section.text).toContain('h'.repeat(5000));
  });

  it('stops a small file that unpacks to more memory than allowed', async () => {
    // Unpacked bytes are not part of the JavaScript heap, which is all that Node's own limit covers.
    const bomb = await docx(['x'.repeat(150 * 2 ** 20)]);
    expect(bomb.length).toBeLessThan(2 ** 20);
    await expect(extractSections('docx', bomb, { maxOldSpaceMb: 4000, maxMemoryMb: 300 })).rejects.toMatchObject({ code: 'UNREADABLE' });
  }, 30_000);

  it('survives a file that unpacks to more than the memory limit', async () => {
    const bomb = await docx(['x'.repeat(150 * 1024 * 1024)]);
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(await failureCode('docx', bomb, { maxOldSpaceMb: 100 })).toBe('UNREADABLE');
    expect(await extractSections('docx', await docx(['fine']), { maxOldSpaceMb: 100 })).toHaveLength(1);
  });

  it('can be aborted, which is not the document\'s fault', async () => {
    const error = await extractSections('pdf', pdf(['x']), { signal: AbortSignal.abort() }).catch((e) => e);
    expect(error).not.toBeInstanceOf(DocumentError);
    expect(error).toBeInstanceOf(Error);
  });

  it('starts the parser without any of our settings', () => {
    vi.stubEnv('VOYAGE_API_KEY', 'k');
    expect(Object.keys(childEnv()).filter((name) => !['SystemRoot', 'TEMP'].includes(name))).toEqual([]);
  });
});
