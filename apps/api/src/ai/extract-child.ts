// Runs in its own process, without secrets: see extractSections. Handles one document, then is killed.
import { Worker } from "node:worker_threads";
import type { Section } from "./chunk";
import type { DocumentKind, ExtractReply } from "./extract";

const MAX_TEXT_LENGTH = 1_000_000;

// Postgres text cannot hold NUL, or half of a surrogate pair.
const clean = (text: string) => Buffer.from(text.replaceAll("\0", ""), "utf8").toString("utf8");

const whole = (text: string): Section[] => [{ text, page: null, heading: null }];

function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Older Windows text files. Real text has no NUL bytes; renamed binary files do.
    if (bytes.includes(0)) throw new Error("not text");
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function markdownSections(text: string): Section[] {
  const sections: (Section & { hasBody: boolean })[] = [{ text: "", page: null, heading: null, hasBody: false }];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const mark = /^ {0,3}(```|~~~)/.exec(line)?.[1];
    if (mark) fence = fence === null ? mark : fence === mark ? null : fence;
    const heading = fence === null && !mark ? /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)?.[1] : undefined;
    // Cut, because it is stored with every passage of its section; the text keeps all of it.
    if (heading) sections.push({ text: "", page: null, heading: heading.slice(0, 200), hasBody: false });
    const section = sections[sections.length - 1];
    section.text += `${line}\n`;
    if (!heading && line.trim()) section.hasBody = true;
  }
  // A heading with nothing under it is no answer to a search.
  const withBody = sections.filter((section) => section.hasBody);
  return withBody.length > 0 ? withBody.map(({ text, page, heading }) => ({ text, page, heading })) : whole(text);
}

async function read(kind: DocumentKind, bytes: Buffer): Promise<Section[]> {
  if (kind === "pdf") {
    const { extractText } = await import("unpdf");
    const { text } = await extractText(new Uint8Array(bytes));
    return text.map((page, i) => ({ text: page, page: i + 1, heading: null }));
  }
  if (kind === "docx") {
    const { extractRawText } = await import("mammoth");
    return whole((await extractRawText({ buffer: bytes })).value);
  }
  const text = decodeText(bytes);
  return kind === "markdown" ? markdownSections(text) : whole(text);
}

async function extract(kind: DocumentKind, bytes: Buffer): Promise<ExtractReply> {
  let sections: Section[];
  try {
    sections = (await read(kind, bytes)).map((section) => ({
      ...section,
      text: clean(section.text),
      heading: section.heading && clean(section.heading),
    }));
  } catch (error) {
    return { code: (error as Error)?.name === "PasswordException" ? "PASSWORD_PROTECTED" : "UNREADABLE" };
  }
  const length = sections.reduce((sum, { text }) => sum + text.length, 0);
  if (length > MAX_TEXT_LENGTH) return { code: "TOO_MUCH_TEXT" };
  if (!sections.some(({ text }) => text.trim())) return { code: "NO_TEXT" };
  return { sections };
}

// Node's own memory limit leaves out unpacked bytes, so a small file could still fill the machine.
// On a thread of its own, because a parser can block this one for seconds.
function limitMemory(maxMemoryMb: number) {
  const code = `setInterval(() => {
    if (process.memoryUsage.rss() > ${maxMemoryMb * 2 ** 20}) process.kill(process.pid, "SIGKILL");
  }, 20)`;
  const watcher = new Worker(code, { eval: true, execArgv: [] });
  return new Promise<void>((resolve) =>
    watcher.once("online", () => {
      watcher.unref(); // must not keep this process alive if its parent is gone
      resolve();
    })
  );
}

process.once("message", async ({ kind, bytes, maxMemoryMb }: { kind: DocumentKind; bytes: Uint8Array; maxMemoryMb: number }) => {
  await limitMemory(maxMemoryMb);
  process.send!(await extract(kind, Buffer.from(bytes)));
});
