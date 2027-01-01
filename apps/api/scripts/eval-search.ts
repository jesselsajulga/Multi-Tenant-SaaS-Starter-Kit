import "dotenv/config";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { safeErrorSummary } from "../src/storage/safe-error";
import { onDatabaseOf } from "../tests/db-urls";
import { TEST_DATABASE_MARKER } from "../tests/isolated-db";

// Measures how often search finds the right document. Calls Voyage AI for real, so it needs
// VOYAGE_API_KEY and costs a little; the documents are invented. Do not run it beside the tests.
const USAGE = "Usage: npm run eval:search -- --database <marked test database>";
const TOP = 5;
const TARGET = 0.9;
const MODES = ["hybrid", "vector", "keyword"] as const;
const KINDS = ["same-words", "different-words", "exact-term"] as const;

interface Question {
  question: string;
  expectedFile: string;
  kind: (typeof KINDS)[number];
}

const folder = path.join(__dirname, "..", "evals", "search");
const documents = readdirSync(path.join(folder, "documents"));
const questions: Question[] = JSON.parse(readFileSync(path.join(folder, "questions.json"), "utf8"));

function databaseArgument() {
  try {
    return parseArgs({ options: { database: { type: "string" } } }).values.database;
  } catch {
    return undefined;
  }
}

async function main() {
  const name = databaseArgument();
  if (!name || !process.env.DATABASE_URL) throw USAGE;

  // Before anything imports src/db, which reads these addresses once.
  const target = new URL(process.env.DATABASE_URL);
  target.pathname = `/${name}`;
  process.env.DATABASE_URL = target.href;
  for (const login of ["TENANT_DATABASE_URL", "SYSTEM_DATABASE_URL"]) {
    process.env[login] = onDatabaseOf(process.env[login], target.href);
  }

  const { adminDb } = await import("../tests/admin-db.js");
  const { disconnectDatabases } = await import("../src/db.js");
  let organizationId: string | undefined;
  try {
    const [{ marker }] = await adminDb.$queryRaw<{ marker: string | null }[]>`
      SELECT shobj_description(oid, 'pg_database') AS "marker" FROM pg_database WHERE datname = current_database()`;
    if (marker !== TEST_DATABASE_MARKER) throw `Refused: "${name}" is not marked as a test database.`;

    const { id } = await adminDb.organization.create({ data: { name: "Search evaluation", aiAccess: { create: {} } } });
    organizationId = id;
    await indexDocuments(id, adminDb);
    await measure(id);
  } finally {
    if (organizationId) {
      await adminDb.$transaction([
        adminDb.$executeRaw`SELECT set_config('app.allow_organization_deletion', 'true', TRUE)`,
        adminDb.organization.delete({ where: { id: organizationId } }),
      ]);
    }
    await adminDb.$disconnect();
    await disconnectDatabases();
  }
}

// Through the real worker, with the files read from disk.
async function indexDocuments(organizationId: string, { project, file, documentIndex }: typeof import("../tests/admin-db.js").adminDb) {
  const { enqueueMissingDocuments, processNextDocument } = await import("../src/workers/document-index.worker.js");
  const { id: projectId } = await project.create({ data: { name: "Documents", organizationId } });
  await file.createMany({
    data: documents.map((name) => ({
      name, originalName: name, mimeType: "text/markdown", size: 1n, status: "READY" as const,
      storageKey: `${organizationId}/${name}`, organizationId, projectId,
    })),
  });
  const read = async (storageKey: string) => {
    if (!storageKey.startsWith(`${organizationId}/`)) throw new Error("Not part of this evaluation");
    return readFileSync(path.join(folder, "documents", path.basename(storageKey)));
  };
  const logger = { info() {}, warn: console.warn, error: console.error };

  await enqueueMissingDocuments();
  while ((await processNextDocument({ read, logger })) !== "idle");
  const ready = await documentIndex.count({ where: { organizationId, status: "READY" } });
  if (ready !== documents.length) throw `Only ${ready} of ${documents.length} documents were indexed; see the warnings above.`;
}

async function measure(organizationId: string) {
  const { searchDocuments } = await import("../src/ai/search.js");
  const percent = (hits: number, total: number) => `${hits}/${total} (${Math.round((100 * hits) / total)}%)`;

  for (const mode of MODES) {
    const missed: Question[] = [];
    for (const item of questions) {
      const { results, keywordOnly } = await searchDocuments(organizationId, item.question, mode);
      // A fallback would pass off keyword results as the hybrid score.
      if (keywordOnly) throw "Voyage AI stopped answering, so the result would be wrong. Try again later.";
      if (!results.slice(0, TOP).some(({ fileName }) => fileName === item.expectedFile)) missed.push(item);
    }
    console.log(`\n${mode}: right document in the top ${TOP}: ${percent(questions.length - missed.length, questions.length)}`);
    for (const kind of KINDS) {
      const total = questions.filter((q) => q.kind === kind).length;
      console.log(`  ${kind}: ${percent(total - missed.filter((q) => q.kind === kind).length, total)}`);
    }
    for (const { question, expectedFile } of missed) console.log(`  missed: "${question}" (expected ${expectedFile})`);

    if (mode === "hybrid" && questions.length - missed.length < TARGET * questions.length) {
      console.log(`  Below the ${TARGET * 100}% target.`);
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  // Strings are the messages above; anything else may quote connection details.
  console.error(typeof error === "string" ? error : safeErrorSummary(error));
  process.exitCode = 1;
});
