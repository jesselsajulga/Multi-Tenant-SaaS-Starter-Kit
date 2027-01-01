// A page of a PDF, a headed part of a Markdown file, or a whole document.
export type Section = { text: string; page: number | null; heading: string | null };
export type Chunk = { ordinal: number; page: number | null; heading: string | null; content: string };

const MAX_LENGTH = 2000;
const OVERLAP = 200;
// Best place to cut first: paragraph, line, sentence, word.
const BREAKS = [/\n\s*\n/g, /\n/g, /[.!?]\s/g, /\s/g];

// Moves a cut off the middle of a surrogate pair (an emoji), which Postgres would reject.
const wholeCharacter = (text: string, index: number) =>
  /[\uD800-\uDBFF]/.test(text[index - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[index] ?? "") ? index - 1 : index;

function endOfChunk(text: string, start: number): number {
  const limit = start + MAX_LENGTH;
  if (limit >= text.length) return text.length;
  const window = text.slice(start, limit);
  for (const pattern of BREAKS) {
    const last = [...window.matchAll(pattern)].at(-1);
    // A break in the first half would leave a very short passage.
    if (last && last.index > MAX_LENGTH / 2) return start + last.index + last[0].length;
  }
  return wholeCharacter(text, limit);
}

// Repeats the end of the last passage, from a word start, so a sentence cut in two is still found.
function startOfNext(text: string, end: number): number {
  const from = end - OVERLAP;
  const word = text.slice(from, end).search(/\s\S/);
  return word >= 0 ? from + word + 1 : wholeCharacter(text, from);
}

// Each section is split on its own, so a passage has exactly one page and one heading.
export function chunkSections(sections: Section[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const { text, page, heading } of sections) {
    for (let start = 0; start < text.length; ) {
      const end = endOfChunk(text, start);
      const content = text.slice(start, end).trim();
      if (content) chunks.push({ ordinal: chunks.length, page, heading, content });
      start = end === text.length ? end : startOfNext(text, end);
    }
  }
  return chunks;
}
