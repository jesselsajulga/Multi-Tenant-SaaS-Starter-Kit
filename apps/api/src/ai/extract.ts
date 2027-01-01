import { fork } from "node:child_process";
import path from "node:path";
import { SafeMessageError } from "../storage/safe-error";
import type { Section } from "./chunk";

export type DocumentKind = "pdf" | "docx" | "markdown" | "text";
export type FailureCode = "TOO_LARGE" | "NO_TEXT" | "PASSWORD_PROTECTED" | "UNREADABLE" | "TOO_MUCH_TEXT";

// The document itself cannot be indexed, so trying again would not help.
export class DocumentError extends SafeMessageError {
  constructor(readonly code: FailureCode) {
    super(`Document cannot be indexed: ${code}`);
    this.name = "DocumentError";
  }
}

// By name: browsers often send no type for Markdown. The parser rejects content that does not match.
const KINDS: Record<string, DocumentKind> = {
  ".pdf": "pdf", ".docx": "docx", ".md": "markdown", ".markdown": "markdown", ".txt": "text",
};
export const SUPPORTED_EXTENSIONS = Object.keys(KINDS);

export function documentKind(originalName: string): DocumentKind | null {
  return KINDS[path.extname(originalName).toLowerCase()] ?? null;
}

export type ExtractReply = { sections: Section[] } | { code: FailureCode };

// Only what Windows needs to start a process: the parser must not hold any of our secrets.
export function childEnv(): NodeJS.ProcessEnv {
  const { SystemRoot, TEMP } = process.env;
  return { ...(SystemRoot && { SystemRoot }), ...(TEMP && { TEMP }) };
}

// Uploaded files are untrusted, so they are parsed in a process of their own, which is killed when it
// takes too long or too much memory.
export function extractSections(
  kind: DocumentKind,
  bytes: Buffer,
  { timeoutMs = 60_000, maxOldSpaceMb = 512, maxMemoryMb = 1024, signal }:
    { timeoutMs?: number; maxOldSpaceMb?: number; maxMemoryMb?: number; signal?: AbortSignal } = {}
): Promise<Section[]> {
  return new Promise((resolve, reject) => {
    const extension = path.extname(__filename); // .ts under tsx and Vitest, .js once built
    const child = fork(path.join(__dirname, `extract-child${extension}`), {
      cwd: path.join(__dirname, "..", ".."),
      env: childEnv(),
      execArgv: [`--max-old-space-size=${maxOldSpaceMb}`, ...(extension === ".ts" ? ["--import", "tsx"] : [])],
      serialization: "advanced",
      // Parsers print warnings that can quote the document.
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });

    let reply: ExtractReply | undefined;
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    if (signal?.aborted) kill();

    // Settles only once the process is gone.
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) reject(new SafeMessageError("Text extraction was stopped"));
      else if (reply && "sections" in reply) resolve(reply.sections);
      else reject(new DocumentError(reply?.code ?? "UNREADABLE"));
    };
    child.once("message", (message) => {
      reply = message as ExtractReply;
      kill();
    });
    child.once("exit", settle);
    child.once("error", (error) => {
      // Could not be started: our problem, not the document's. Later errors are followed by exit.
      if (child.pid === undefined) {
        clearTimeout(timer);
        reject(error);
      }
    });
    child.send({ kind, bytes, maxMemoryMb }, () => {}); // a failure here ends in exit
  });
}
