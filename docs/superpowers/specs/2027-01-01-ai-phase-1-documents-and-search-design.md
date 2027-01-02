# AI Phase 1, documents and search: design

Approved by the owner in conversation on 2027-01-01. The overall direction (extend the current stack, Claude and
Voyage, invite-only demo, five phases) was approved in conversation on 2027-01-01.

## Why

Turn the starter kit into an AI SaaS where each organization searches its own documents and gets cited
answers. This phase makes documents searchable. Phase 2 (cited answers) uses the same search.

## Goals

- Files in an approved organization are indexed in the background: PDF, Word (.docx), Markdown, text.
- Members search the whole workspace by meaning and by keyword, and see the file, page and passage.
- Members see whether each file is searchable and, if not, why.
- One workspace's text never reaches another, enforced by row-level security and proven by tests.
- Only the operator can approve an organization. Nothing in the API can.
- Search quality is measured, not assumed.

## Non-goals

- Chat, generated answers, money limits and a cost ledger (Phase 2). Deployment (Phase 3).
- Scanned PDFs (OCR), images, spreadsheets, old `.doc` files.
- Per-document permissions: every member can already open every file.
- An approximate vector index, a reranking model, or a general job queue.

## What would make this a failure

- Passages or query text in logs, errors, audit entries or URLs.
- A crafted file that takes down the API or reads its secrets.
- Chunks that remain after their file is deleted.
- CI or browser tests that call a paid service.

## Approaches

1. **Postgres with pgvector, and a worker process in this codebase (chosen by the owner).** RLS, audit
   and cascading deletes extend to AI data. We write the retrieval code.
2. **Python service and a vector database.** Better document tools, but isolation and deletion would
   have to be built and proven twice.
3. **Hosted retrieval.** Quickest, but customer text sits in another system and it shows least.

## Database image

Local Postgres is `postgres:15-alpine`, which has no pgvector.

- **Chosen:** a small Dockerfile that adds pinned pgvector 1.0.0 to `postgres:15-alpine`. The existing
  volume is used as it is, and text sorting does not change.
- **Rejected: dump and restore into the Debian pgvector image** (suggested earlier in conversation). A
  new cluster has a new system identifier. The storage bucket's ownership marker records it, and there
  is no recovery procedure for a marker that no longer matches.
- **Rejected: the Debian image on the existing volume.** Text indexes sort differently and would all
  need rebuilding.

CI databases start empty, so CI uses `pgvector/pgvector:1.0.0-pg15`. Before the local switch: take a
`pg_dump` backup and have the owner approve the container change. The migration runs
`CREATE EXTENSION vector`, which needs a superuser (pgvector is not a trusted extension). The local and CI
owners are superusers; a hosted database must offer the extension (checked in Phase 3).

## Data

All three tables get RLS, grants for each role, and entries in `tests/db-privileges.test.ts`.

**AiAccess**: one row per approved organization: `organizationId` (key), `enabled`, `createdAt`,
`updatedAt`.

**DocumentIndex**: one row per file, and also the job.
- `fileId` (key), `organizationId`; foreign key to the file and organization together, cascading.
- `status`: `PENDING`, `PROCESSING`, `READY`, `FAILED`; `failureCode`.
- `attempts`, `nextAttemptAt`, `lockedAt`, `lockToken`.
- `chunkCount`, `embeddingModel`, `createdAt`, `updatedAt`.

**DocumentChunk**: `id`, `organizationId`, `fileId` (cascading, tenant-aware), `ordinal`,
`page` (PDF only), `heading` (Markdown only), `content`, `embedding vector(1024)`.
Indexes: `organizationId`, unique `(fileId, ordinal)`, and GIN on the English `tsvector` of `content`.

| Table | `app_user` (inside a workspace) | `app_system` (bypasses RLS) |
|---|---|---|
| AiAccess | none | SELECT |
| DocumentIndex | SELECT, UPDATE | SELECT, INSERT, UPDATE |
| DocumentChunk | SELECT, INSERT, DELETE | none |

The login that bypasses RLS therefore cannot read document text, and the API cannot approve an
organization.

## Access

- `npm run ai:access -- --database <db> --organization <id> --enable|--disable` writes `AiAccess` using
  `DATABASE_URL`, like the other operator commands. It prints the workspace name and database first.
- `AI_ENABLED=true` turns the feature on for the whole site. Otherwise AI routes answer as not enabled
  and the worker refuses to start. When it is on, startup requires `VOYAGE_API_KEY`.
- Disabling an organization stops search and new indexing at once and keeps its index. Deleting files
  still deletes their chunks.
- Approval is in this phase because indexing already costs money.

## Indexing

A separate process, `npm run worker:documents`, handles one file at a time:

1. **Find work.** Add a `DocumentIndex` row for each `READY` file of a supported type, in an approved
   organization, that has none. New uploads, existing files and new approvals all take this one path, so
   the upload routes do not change. The type comes from the original filename's extension, because
   browsers often send no type for Markdown; the parser then rejects content that does not match.
2. **Claim** one due job with `FOR UPDATE SKIP LOCKED` and a lock token, as the cleanup worker does.
   Jobs locked for over 10 minutes can be claimed again.
3. **Download** from storage, with a timeout and a 20 MB limit.
4. **Extract** in a child process with an empty environment, a 60 second limit and a memory limit. It is
   killed when it exceeds either. Uploaded files are untrusted, so the parser never holds credentials.
   PDF uses `unpdf`, Word uses `mammoth`; Markdown and text need no library.
5. **Split** into passages of about 2,000 characters with 200 of overlap, at paragraph breaks where
   possible. A passage never crosses a PDF page, so its page number is exact.
6. **Embed** in batches with Voyage `voyage-4`, 1024 dimensions, `input_type: document`.
7. **Save** in one `app_user` transaction: replace the file's chunks, record the tokens as `AI_TOKENS`
   usage, and mark the job `READY` only if the lock token still matches. If the file was deleted
   meanwhile, nothing is saved.

Temporary failures (network, rate limit, storage) retry up to 5 times with growing delays. Permanent
ones fail at once with a code: `TOO_LARGE`, `NO_TEXT` (includes scans), `PASSWORD_PROTECTED`,
`UNREADABLE`, `TOO_MUCH_TEXT` (over 1,000,000 characters). A file that runs out of retries, or that Voyage
refuses, gets `UNAVAILABLE`. Logs hold IDs, codes, counts and timings
only, through `safeErrorSummary`. Shutdown finishes or releases the current job.

## Search

`POST /organizations/:organizationId/search` with `{ query }`, 1 to 500 characters. It is a POST because
full URLs are logged.

1. Check the session, membership and AI access, then a limit of 30 searches a minute per user.
2. Embed the query (`input_type: query`, 5 second timeout) and record its tokens.
3. In one `app_user` transaction, take the 20 nearest passages by cosine distance and the 20 best
   keyword matches. Combine them with Reciprocal Rank Fusion and return the top 10.
4. Each result has the file, project, page or heading, and passage.

If Voyage is down, search returns keyword results and says so. Vector search is exact: with no
approximate index, Postgres compares every passage in the workspace, so the tenant filter cannot hide
matches. Add an index when a measured workspace is too slow (proposed trigger: over 300 ms in the
database at the 95th percentile).

Other routes:
- `GET /organizations/:organizationId/ai` returns whether AI is enabled.
- The project file list gains each file's index status and failure code.
- `POST /projects/:projectId/files/:fileId/reindex` retries a `FAILED` file. Any member may use it.

## Web

- A "Search" page in the workspace, linked in both navigation menus when AI is enabled:

```
Search documents
[ how long do refunds take?                    ] [Search]

Refund policy.pdf   page 3   Customer Support
"Refunds are issued within 14 days of ..."              Download

handbook.md   Returns   Operations
"Customers can return an item if ..."                   Download
```

- It has loading, empty, no-results, keyword-only and error states, and says that documents are
  processed by Voyage AI.
- The file browser shows "Searchable", "Processing" or "Not searchable" with the reason and a retry.
- Passages are shown as plain text, never as HTML.

## Tests

- **Isolation:** with two workspaces holding near-identical text, neither search path returns the
  other's passages. Direct reads and writes as `app_user` across workspaces are refused.
- **Access:** unapproved and disabled organizations, non-members, `AI_ENABLED` off. No API route can
  change `AiAccess`.
- **Worker:** retries, permanent failures, stale locks, two workers at once, a file deleted midway, and
  a parser that hangs or uses too much memory.
- **Deletion:** file, folder, project and workspace deletion all remove the chunks.
- **Redaction:** passages, queries and the Voyage key never reach logs or errors.
- **Browser:** upload a file, see it become searchable, find a passage.
- Tests replace Voyage with a local stub through `VOYAGE_API_URL`, so they need no key and cost nothing.

**Search quality:** a small synthetic document set and about 30 questions with known answers, including
some in different words from the document. `npm run eval:search` compares vector, keyword and combined
search by how often the right file is in the top 5. Proposed target for combined search: 90%. It calls
Voyage, so it is run by hand and not in CI.

## Owner's setup

- A Voyage account with a payment method, opted out of training on your data, and its key in the API
  environment file. Needed only for real indexing and the quality run.
- Approval for the local database image change, after the backup.

## Known limits

- There is no money limit until Phase 2, so this phase stays local.
- Approving an organization sends all its supported files to Voyage, including existing ones.
- Keyword search uses English word forms. Search by meaning covers other languages.
- Word documents have no page numbers, and headings are kept only for Markdown.

## Calls made here for the owner to check

Separate worker process; approval moved into this phase; 20 MB and 1,000,000 character limits; passage
size; 30 searches a minute; any member can retry; the 90% target.

## Left to the builder

File and module layout, exact retry delays, batch size, memory limit, and wording of the states.
