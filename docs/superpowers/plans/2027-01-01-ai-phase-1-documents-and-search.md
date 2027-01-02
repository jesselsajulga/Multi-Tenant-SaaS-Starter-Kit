# AI Phase 1, Documents and Search: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repository subagents cannot run shell commands, so use executing-plans.

**Goal:** Members of an approved organization can search the text of its PDF, Word, Markdown and text files.

**Architecture:** A separate worker finds `READY` files in approved organizations, extracts text in a
credential-free child process, embeds passages with Voyage and saves them in Postgres under RLS. A search
route combines exact vector search and keyword search inside one `app_user` transaction.

**Tech Stack:** Fastify 5, Prisma 7 (raw SQL for vectors), Postgres 15 + pgvector 1.0.0, Voyage `voyage-4`,
unpdf, mammoth, Next.js 16, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2027-01-01-ai-phase-1-documents-and-search-design.md`

## Global Constraints

- Supported extensions, any letter case, from `File.originalName`: `.pdf`, `.docx`, `.md`, `.markdown`, `.txt`.
- Limits: 20 MB per file, 1,000,000 characters of text, passages of 2,000 characters with 200 overlap,
  queries of 1 to 500 characters, 30 searches a minute per user, 5 attempts.
- `voyage-4`, 1024 dimensions; `input_type` is `document` for passages and `query` for searches.
- Passages, queries, filenames and the Voyage key never appear in logs, errors, audit entries or URLs.
- Chunks are read and written only as `app_user` inside a workspace. `app_system` gets no grant on them.
- No test or CI job calls Voyage. Only `npm run eval:search` and real use do.
- API tests run with `DATABASE_URL` set to the marked test database, never the dev database.
- **Ask the owner before:** the backup and container change, installing packages, applying the migration
  to the dev database, and every commit or push. No co-author trailer. The owner edits environment files.

## Review Focus

- A PDF whose text contains NUL characters or broken emoji: it is indexed, not failed (Task 4).
- `REPORT.PDF`, or a renamed image called `notes.pdf`: the first is indexed, the second fails as `UNREADABLE` (Task 4).
- One 50,000 character paragraph with no breaks: split within the size limit, nothing lost (Task 4).
- A search of only common words or punctuation, such as `what is the?`: no error (Task 6).
- Voyage returns too few vectors or the wrong size: the file retries and never becomes `READY` (Task 5).

## Files

| File | Responsibility |
|---|---|
| `docker/postgres/Dockerfile` | `postgres:15-alpine` plus pgvector 1.0.0 |
| `apps/api/prisma/migrations/20270101090000_ai_documents/` | Extension, tables, RLS, grants |
| `apps/api/src/ai/access.ts` | Is AI on for the site and this organization |
| `apps/api/src/ai/voyage.ts` | Voyage HTTP client |
| `apps/api/src/ai/extract.ts`, `extract-child.ts` | Run and contain the file parsers |
| `apps/api/src/ai/chunk.ts` | Split text into passages |
| `apps/api/src/ai/search.ts`, `routes.ts`, `schema.ts` | Search and its routes |
| `apps/api/src/workers/document-index.worker.ts` | Find, claim and index files |
| `apps/api/src/document-worker.ts` | Worker process entry point |
| `apps/api/scripts/ai-access.ts`, `eval-search.ts` | Operator approval; quality run |
| `apps/web/src/app/organizations/[organizationId]/search/page.tsx`, `src/components/search/SearchPanel.tsx` | Search page |
| `e2e/fixtures/voyage-stub.mjs`, `e2e/tests/search.spec.ts` | Browser test |

---

### Task 1: Postgres with pgvector

**Files:** Create `docker/postgres/Dockerfile`. Modify `docker-compose.yml`, `.github/workflows/ci.yml` (both Postgres services).

- [ ] **Step 1:** Write the Dockerfile in two stages: compile tag `v1.0.0` on `postgres:15-alpine` with
  `make OPTFLAGS="" with_llvm=no`, then copy only the built library and extension files into a clean
  `postgres:15-alpine`. `OPTFLAGS=""` keeps the image portable between processors.
- [ ] **Step 2:** Prove it on a throwaway container with no volume and no published port. Run
  `CREATE EXTENSION vector; SELECT '[1,2]'::vector <=> '[2,1]'::vector;`. Expected: `0.2` (rounded). Remove only that container.
- [ ] **Step 3 (owner approval):** Back up every database with `pg_dumpall` to a folder outside the repo.
  Check that the file is not empty and ends with `PostgreSQL database cluster dump complete`.
- [ ] **Step 4:** Record `SELECT system_identifier FROM pg_control_system()` and the `File` and `User` row counts.
- [ ] **Step 5 (same approval):** Point the compose service at the build, keep `postgres_data`, and recreate only `postgres`.
- [ ] **Step 6:** Repeat Step 4. Expected: identical values. The API starts and `/health` answers.
  If not, return to the `postgres:15-alpine` image on the same volume.
- [ ] **Step 7:** Set both CI Postgres services to `pgvector/pgvector:1.0.0-pg15`.
- [ ] **Step 8:** Ask to commit: `build: add pgvector to postgres`.

### Task 2: Tables, isolation and grants

**Files:** Modify `prisma/schema.prisma`, `tests/db-privileges.test.ts`. Create the migration and `tests/ai-rls.test.ts`.

**Produces:** models `AiAccess`, `DocumentIndex`, `DocumentChunk`; enum `DocumentIndexStatus` (`PENDING`, `PROCESSING`, `READY`, `FAILED`).

- [ ] **Step 1:** Add the expected privileges to `tests/db-privileges.test.ts`:

```ts
// app_user
AiAccess: [], DocumentIndex: ['SELECT', 'UPDATE'], DocumentChunk: ['DELETE', 'INSERT', 'SELECT'],
// app_system
AiAccess: ['SELECT'], DocumentIndex: ['INSERT', 'SELECT', 'UPDATE'], DocumentChunk: [],
```

- [ ] **Step 2:** Write `tests/ai-rls.test.ts`, seeding two organizations through `adminDb`:
  - `reads only its own chunks and index rows`: as A, both tables return A's rows only.
  - `cannot write a chunk for another organization`: an insert as A with B's ID is rejected.
  - `cannot attach its chunk to another organization's file`: A's ID with B's `fileId` fails the foreign key.
  - `cannot update another organization's index row`: 0 rows changed.
  - `deleting a file removes its index row and chunks`, as `app_user` and as `app_system`.
  - `deleting a folder, project or organization removes the chunks`, through the API routes.
- [ ] **Step 3:** Run both files. Expected: FAIL, the tables do not exist.
- [ ] **Step 4:** Add the models with the spec's columns.
  - `File` gains `@@unique([id, organizationId])`; both document tables reference `(fileId, organizationId)` with cascade.
  - `embedding` is `Unsupported("vector(1024)")`. All three tables cascade from `Organization`.
  - Index `DocumentIndex (status, nextAttemptAt)`, `DocumentChunk (organizationId)`, unique `(fileId, ordinal)`.
- [ ] **Step 5:** Generate the SQL with `prisma migrate dev --create-only` against the test database, then add by hand:
  - `CREATE EXTENSION IF NOT EXISTS vector` first.
  - A GIN index on `to_tsvector('english', "content")`.
  - `ENABLE` and `FORCE ROW LEVEL SECURITY` on all three, and tenant policies on the two document tables
    with the same `USING` and `WITH CHECK` as `File`. `AiAccess` gets no policy, so `app_user` is denied twice.
  - The grants from Step 1.
- [ ] **Step 6:** Apply to the test database and run `ai-rls`, `db-privileges` and `rls` tests. Expected: PASS.
- [ ] **Step 7:** Run `prisma migrate dev --create-only` again. Expected: no changes found. If Prisma tries to
  drop the GIN index, stop and resolve that before going on.
- [ ] **Step 8:** Ask to commit: `feat(ai): add document index tables with tenant isolation`.

### Task 3: Access control and the Voyage client

**Files:** Create `src/ai/access.ts`, `src/ai/voyage.ts`, `src/ai/routes.ts`, `scripts/ai-access.ts`, `tests/ai-access.test.ts`, `tests/voyage.test.ts`. Modify `src/app.ts`, `src/server.ts`, `package.json`.

**Produces:**
- `aiEnabledForSite(): boolean`, true only when `AI_ENABLED === "true"`
- `assertAiConfigured(): void`, throws `SafeMessageError` when AI is on without `VOYAGE_API_KEY`
- `hasAiAccess(organizationId: string): Promise<boolean>`, site and organization
- `embed(texts: string[], inputType: "document" | "query", options: { timeoutMs: number; signal?: AbortSignal }): Promise<{ embeddings: number[][]; totalTokens: number }>`
- `class EmbeddingError extends SafeMessageError { retryable: boolean }`

- [ ] **Step 1:** Write `tests/ai-access.test.ts`:
  - `GET /organizations/:id/ai` gives `{ enabled: true }` for an approved organization, and `false` with no row, with `enabled = false`, or with `AI_ENABLED` unset.
  - 401 signed out; the usual authorization failure for a non-member.
  - The script refuses a wrong `--database` name, an unknown organization, and both or neither of `--enable` and `--disable`, and changes nothing. Running `--enable` twice succeeds.
- [ ] **Step 2:** Write `tests/voyage.test.ts` against a local HTTP server:
  - Sends `model: "voyage-4"`, `output_dimension: 1024`, `truncation: false` and the given `input_type`.
  - Returns vectors ordered by the response's `index`, and the token total.
  - 429, 5xx, a timeout, a wrong vector count and a wrong vector length are `retryable: true`; 400 and 401 are `false`.
  - No error's message or summary contains the key, the input text or the response body.
- [ ] **Step 3:** Run both. Expected: FAIL.
- [ ] **Step 4:** Implement. Use `fetch` with `AbortSignal`; the base URL is `VOYAGE_API_URL`, default
  `https://api.voyageai.com/v1`. Call `assertAiConfigured()` in `server.ts` beside `assertEmailConfigured()`.
- [ ] **Step 5:** Implement the script: `npm run ai:access -- --database <db> --organization <id> --enable|--disable`.
  It connects with `DATABASE_URL`, checks the database name as `requeue-storage-cleanup-jobs.ts` does, and
  prints the workspace name.
- [ ] **Step 6:** Run both. Expected: PASS. Ask to commit: `feat(ai): add operator-only access and embeddings client`.

### Task 4: Text extraction and splitting

**Files:** Create `src/ai/extract.ts`, `src/ai/extract-child.ts`, `src/ai/chunk.ts`, `tests/ai-extract.test.ts`, `tests/ai-chunk.test.ts`, `tests/fixtures/documents/`. Modify `package.json`.

**Produces:**
- `type Section = { text: string; page: number | null; heading: string | null }`
- `type FailureCode = "TOO_LARGE" | "NO_TEXT" | "PASSWORD_PROTECTED" | "UNREADABLE" | "TOO_MUCH_TEXT"`
- `class DocumentError extends SafeMessageError { code: FailureCode }`
- `documentKind(originalName: string): "pdf" | "docx" | "markdown" | "text" | null`
- `extractSections(kind, bytes: Buffer, options?: { timeoutMs?: number; maxOldSpaceMb?: number }): Promise<Section[]>`
- `chunkSections(sections: Section[]): { ordinal: number; page: number | null; heading: string | null; content: string }[]`

- [ ] **Step 1 (owner approval):** Install `unpdf` and `mammoth` in `apps/api`.
- [ ] **Step 2:** Write `tests/ai-chunk.test.ts`:
  - Every passage is at most 2,000 characters, and ordinals run from 0.
  - Two pages never share a passage.
  - Neighbors on one page overlap by at most 200 characters.
  - A 50,000 character paragraph with no breaks loses nothing.
  - An emoji at a cut is never split: `content.isWellFormed()` is true.
  - Whitespace-only sections give no passages.
- [ ] **Step 3:** Write `tests/ai-extract.test.ts` with small synthetic fixtures:
  - A two-page PDF gives pages 1 and 2; `REPORT.PDF` is `"pdf"`; `photo.png` is `null`.
  - Word gives its text. Markdown gives one section per heading, and `#` inside a code fence is not a heading.
  - Text with NUL characters and lone surrogates comes back clean.
  - A PDF with no text is `NO_TEXT`, a locked one `PASSWORD_PROTECTED`, a PNG named `.pdf` `UNREADABLE`, and 1,000,001 characters `TOO_MUCH_TEXT`.
  - A child over its time limit is killed, leaves no process and gives `UNREADABLE`. So does one over its memory limit.
  - The child cannot see `DATABASE_URL` or `VOYAGE_API_KEY`.
- [ ] **Step 4:** Run both. Expected: FAIL.
- [ ] **Step 5:** Implement the splitter. Cut at the last paragraph break in the window, then line break,
  sentence end, space, and finally the limit.
- [ ] **Step 6:** Implement extraction. `fork` the child with `env` holding only what the OS needs to start it
  (`SystemRoot` and `TEMP` on Windows), `--max-old-space-size=512` and a 60 second kill timer. Send the
  bytes over IPC with `serialization: "advanced"`. Enforce the character limit in the child, before it
  replies. `unpdf` is ESM only, so load it with `await import()`. The child file must resolve under `tsx`,
  Vitest and the built `dist`.
- [ ] **Step 7:** Run both, then `npm run build` and extract one fixture with the built code. Expected: PASS.
  Ask to commit: `feat(ai): extract and split documents in a contained process`.

### Task 5: Indexing worker

**Files:** Create `src/workers/document-index.worker.ts`, `src/document-worker.ts`, `tests/document-index.worker.test.ts`. Modify `src/storage/service.ts`, `package.json`.

**Consumes:** Tasks 3 and 4.
**Produces:**
- `readStoredObject(storageKey: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer>` in `storage/service.ts`
- `enqueueMissingDocuments(): Promise<number>`
- `processNextDocument(deps?: { embed?: typeof embed; read?: typeof readStoredObject; extract?: typeof extractSections }): Promise<"indexed" | "failed" | "retry" | "idle">`
- `startDocumentWorker(options: { intervalMs?: number; logger }): { stop(): Promise<void> }`

- [ ] **Step 1:** Write the tests on the isolated database (`useIsolatedTestDatabase`), with fake `deps`:
  - Enqueue adds rows only for `READY`, supported files in approved organizations; a second run adds 0.
  - Success saves the chunks, `chunkCount`, `embeddingModel`, `READY` and one `AI_TOKENS` usage event.
  - Indexing the same file again replaces its chunks.
  - A retryable error gives `PENDING` with a later `nextAttemptAt`; the fifth gives `FAILED`, code `UNAVAILABLE`.
  - Each `DocumentError` and a non-retryable `EmbeddingError` fail at once. The latter's code is `UNAVAILABLE`.
  - Two calls at once never process the same file. A lock older than 10 minutes is claimed again.
  - If the lock token changed, or the file was deleted midway, no chunks and no usage are saved.
  - After an organization is disabled, its pending files are not claimed.
  - Logs contain no filename, passage or key.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
  - Claim through `prisma`, with the cleanup worker's `SKIP LOCKED` and lock token pattern.
  - Check `File.size` before downloading, and count bytes while downloading.
  - Embed 64 passages per request, 30 second timeout.
  - Save through `tenantDb.$transaction` with `SET LOCAL ROLE app_user`, the tenant setting and
    `timeout: 60_000`. Lock the index row by token first, then insert chunks with parameterized raw SQL, 50 at a time.
  - Retry after 1, 5, 15 and 60 minutes.
  - Keep the 10 minute lock longer than the worst case: 30 s download + 60 s extraction + 9 batches x 30 s + 60 s save = 7 minutes. State this in a comment.
- [ ] **Step 4:** Implement the entry point. It calls `assertLimitedLogins()` and `assertAiConfigured()`, refuses
  to start when `AI_ENABLED` is not `true`, checks for work every 5 seconds, and uses
  `createShutdownHandler`. On stop, it releases the current job without using up an attempt.
  Scripts: `worker:documents` (tsx) and `worker:documents:start` (dist).
- [ ] **Step 5:** Run the new tests and the storage cleanup tests. Expected: PASS. Ask to commit: `feat(ai): index documents in a background worker`.

### Task 6: Search API

**Files:** Create `src/ai/search.ts`, `src/ai/schema.ts`, `tests/ai-search.test.ts`. Modify `src/ai/routes.ts`, `src/rate-limits.ts`, `src/files/routes.ts`, `tests/files.test.ts`.

**Consumes:** `embed`, `hasAiAccess`.
**Produces:**
- `searchDocuments(organizationId: string, query: string, mode?: "hybrid" | "vector" | "keyword"): Promise<{ results: SearchResult[]; keywordOnly: boolean }>`
- `SearchResult = { fileId, fileName, projectId, projectName, page, heading, content }`
- File list items gain `index: { status: DocumentIndexStatus; failureCode: string | null } | null`

- [ ] **Step 1:** Write `tests/ai-search.test.ts` with fixed vectors:
  - Two organizations with near-identical text: neither mode returns the other's passages.
  - A passage found by both methods ranks above one found by one. At most 10 results.
  - `how long do refunds take` finds "Refunds are issued within 14 days" in keyword mode.
  - `what is the?` and `!!!` return 200.
  - Voyage failing gives keyword results with `keywordOnly: true`.
  - Empty, whitespace-only and 501 character queries give 400.
  - 403 with code `AI_NOT_ENABLED` without access, and Voyage is not called. 401 signed out; non-members refused.
  - Each search records its tokens as `AI_TOKENS`. The query is absent from logs.
  - The 31st search in a minute by one user gives 429; another user on the same IP is not limited.
- [ ] **Step 2:** Add file tests: the list returns `index`. Reindex moves `FAILED` to `PENDING` with 0 attempts,
  gives 409 for any other status, 403 without AI access and 404 for another organization's file.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement. Take 20 candidates from each method, joined with `File` and `Project`, in one
  `getTenantPrisma(id).$transaction`. Filter on `organizationId` explicitly as well as through RLS. Score is the
  sum of `1 / (60 + rank)`. Plain keyword queries require every word, so match any word instead:

```sql
replace(plainto_tsquery('english', $1)::text, ' & ', ' | ')::tsquery
```

- [ ] **Step 5:** Run the two test files. Expected: PASS. Ask to commit: `feat(ai): search workspace documents`.

### Task 7: Search page and file status

**Files:** Create the search page and `SearchPanel.tsx`. Modify `Sidebar.tsx`, `MobileNav.tsx`, `Header.tsx`, the organization `layout.tsx`, `components/files/types.ts`, `FileBrowser.tsx`, `FileRowActions.tsx`.

- [ ] **Step 1:** Read the relevant guides in `apps/web/node_modules/next/dist/docs/` and use the `frontend-ui-engineering` skill.
- [ ] **Step 2:** The layout reads `GET /organizations/:id/ai` and passes `aiEnabled` to both menus. "Search" goes in
  the WORK group only when it is true. If that request fails, the page still renders, without the link.
- [ ] **Step 3:** Build the page to the spec's sketch.
  - States: start, loading, results, no results, keyword only, rate limited, error, not enabled.
  - Notice: "Documents in this workspace are processed by Voyage AI to make them searchable."
  - Render passages as text. Keep the query out of the page URL. Announce the result count to screen readers.
  - Download uses the existing download-url route.
- [ ] **Step 4:** File rows show "Searchable", "Processing" or "Not searchable"; nothing when `index` is null.

| Code | Reason shown |
|---|---|
| `TOO_LARGE` | The file is over 20 MB. |
| `NO_TEXT` | No text was found. Scanned documents aren't supported. |
| `PASSWORD_PROTECTED` | The file is password protected. |
| `UNREADABLE` | The file could not be read. |
| `TOO_MUCH_TEXT` | The document is too long. |
| `UNAVAILABLE` | Processing failed. Try again. |

- [ ] **Step 5:** Run `npm run lint`, `npm run build` and `node --test src/lib/*.test.mjs`. Expected: no errors. Ask to commit: `feat(web): add document search`.

### Task 8: Browser test

**Files:** Create the stub and `search.spec.ts`. Modify `playwright.config.ts`, `e2e/README.md`.

- [ ] **Step 1:** Write the stub on port 4199. It returns the same 1024-number unit vector for the same words, so shared
  words score as similar, and it has a `/health` route.
- [ ] **Step 2:** Add it as a Playwright web server. Give the test API `AI_ENABLED=true`, `VOYAGE_API_URL` pointing
  at the stub and a fake key. The spec runs the guard, then starts the worker in `beforeAll` with the same
  database, bucket and AI settings, and stops it in `afterAll`.
- [ ] **Step 3:** Write the tests:
  - Approve the organization in the test database, upload a Markdown file, see "Searchable", search and see the passage and filename.
  - A file containing `<img src=x onerror=alert(1)>` shows it as text.
  - A second, unapproved workspace has no Search link, and its page says search is not enabled.
- [ ] **Step 4:** Run `npm run test:guard` and `npm test`. Expected: PASS, including the existing tests. Ask to commit: `test(e2e): cover document search`.

### Task 9: Search quality

**Files:** Create `scripts/eval-search.ts`, `apps/api/evals/search/documents/` (10 synthetic documents), `evals/search/questions.json`. Modify `package.json`.

- [ ] **Step 1:** Write the documents for one invented company, with overlapping topics so wrong answers are tempting.
- [ ] **Step 2:** Write 30 questions as `{ question, expectedFile, kind }`: 12 `same-words`, 12 `different-words`, 6 `exact-term` (codes, names).
- [ ] **Step 3:** Write the script. It requires `--database <db>`, refuses any database without the test marker,
  indexes the set into a temporary organization, runs all three modes, prints hit rate in the top 5 per
  mode and kind plus each miss, and deletes that organization, even after an error.
- [ ] **Step 4 (owner's Voyage key):** Run it. Target: hybrid at least 90%, so 27 of 30. If it misses, report the
  misses and propose a change. Do not edit questions to pass. Ask to commit: `test(ai): measure search quality`.

### Task 10: Finish

- [ ] **Step 1:** Update `CLAUDE.md`: the image, the worker, the three tables and their grants, operator-only access, the
  new settings (`AI_ENABLED`, `VOYAGE_API_KEY`, `VOYAGE_API_URL`) and the no-logging rule.
- [ ] **Step 2:** Update `ROADMAP.md`: add the five AI phases, tick only what is verified, and change the usage metering
  note to say what now records usage and that the Stripe sync is still not called.
- [ ] **Step 3:** Run the full API suite on the marked test database, both builds, web lint and tests, and the browser tests. Record the real results.
- [ ] **Step 4 (owner approval):** Apply the migration to the dev database, approve one workspace, and index and search one real PDF.
- [ ] **Step 5:** Run `ponytail:ponytail-review`, then the `security-reviewer` agent on the whole branch. Fix what is confirmed.
- [ ] **Step 6:** Report results, remaining risks and anything untested. Ask before pushing.
