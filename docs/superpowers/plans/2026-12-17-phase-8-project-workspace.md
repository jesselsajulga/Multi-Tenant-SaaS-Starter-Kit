# Phase 8 Project Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a project a workspace where any member manages folders and files in the browser,
on top of a small UI foundation, with the API fixes the design review found.

**Architecture:** API changes first (Fastify routes + Vitest/supertest against the guarded test
DB), then the web foundation, then server-rendered project pages (`fetchWithSession`, folder in
`?folder=`) with small client components that call `apiClient` and `router.refresh()`. Uploads use
`XMLHttpRequest` for progress. Pure web logic lives in dependency-free `.ts` helpers tested with
`node --test`.

**Tech Stack:** Fastify 5, Prisma 7 (`adapter-pg`), PostgreSQL RLS, Vitest + supertest; Next.js
16, React 19, Tailwind 4, Radix, lucide-react.

**Spec:** `docs/superpowers/specs/2026-12-17-phase-8-project-workspace-design.md` (approved
2026-12-17). Read it with this plan; section references below (2a, F4, Part 5…) point into it.

## Global Constraints

- Project rules (`CLAUDE.md`) win. **Commit steps are proposals:** stage and commit only after the
  owner approves; no pushes, no branches without approval.
- **Test database:** never run API tests against the dev DB. Run every API test command as
  `DATABASE_URL="$TEST_DB_URL" npx vitest run <file>` from `apps/api`, where `$TEST_DB_URL` is the
  marked local test DB the owner confirms before Task 1
  (`postgresql://postgres:password@localhost:5433/saas_starter_worker_test` per the compose
  credentials). Before Task 1, run `DATABASE_URL="$TEST_DB_URL" npx prisma migrate status` and
  confirm it is up to date. Never read `.env`.
- Tenant writes that must be atomic use raw `prisma.$transaction` starting with
  `SET LOCAL ROLE app_user;` and `SELECT set_config('app.current_tenant_id', $orgId, TRUE)`.
- Lock order: lifecycle org → lifecycle project (`storage/lifecycle.ts`); the folder trigger's own
  key is taken inside the statement after them.
- Every deletion path queues `StorageCleanupJob` in the same transaction with
  `nextAttemptAt: uploadWindowClosesAt(file.createdAt)`, `bucket: storageBucket`, `skipDuplicates: true`.
- Upload contract: PUT body is the `File`; send only `Content-Type` from `uploadHeaders`; never set
  `Content-Length`; `mimeType = file.type || "application/octet-stream"`; reject 0 bytes; max
  `100 * 1024 * 1024` bytes; `name` and `originalName` max 255 chars.
- Folder names 1–100 chars (API schema).
- Web: before route/layout code, read `apps/web/node_modules/next/dist/docs/` on layouts,
  `params`/`searchParams` (Promises in 16) and `error.tsx`. New UI follows `DESIGN.md`: tokens,
  `components/ui`, `PageHeader`, no `zinc-400` text, nothing under `text-xs`, focus rings,
  `aria-label` on icon buttons, `ConfirmDialog` for destructive actions.
- `/projects/...` API calls send `x-organization-id: <organizationId>`.
- Copy fixed by the spec (use verbatim):
  - Member on settings: `Only workspace owners can edit or delete projects.`
  - Invalid move (409): `A folder can't be moved into itself or one of its subfolders.`
  - Upload into a gone folder (404): `Folder not found in this project`
  - Folder delete confirm: title `Delete '{name}'?`, description `This deletes {n} folders and {m} files. This can't be undone.` or `This folder is empty.`, button `Delete folder`
  - File delete confirm: title `Delete '{name}'?`, button `Delete file`
  - Empty folder: `This folder is empty`
  - Batch toast: `{n} files uploaded` / `{k} of {n} files uploaded`

## Review Focus

1. **Filenames over 255 chars or exotic Unicode**: client rejects >255 with a message; Unicode
   names upload and display unchanged (test in Task 9 `validateUploadFile`).
2. **The folder you're viewing is deleted (by you or another member)**: you land on its parent,
   or a not-found state with "Back to project root", never a crash (Task 11 step; Task 10 not-found).
3. **Network drop or 403/expired URL mid-PUT**: the row shows failed with Retry; Retry requests a
   new URL (Task 12 manual check; the web app has no component test runner until Phase 9, so
   items 2–5 are manual checks in their tasks and become Playwright cases in Phase 9).
4. **Double submit** on any dialog or delete: action disabled while pending (Task 11 dialogs use
   `isLoading`).
5. **Long folder/project names** in breadcrumbs and rows: truncate with full name in `title`, no
   horizontal scroll at 375px (Task 10 manual check).

---

## File Structure

API
- Modify `apps/api/src/projects/routes.ts`: owner-only PUT/DELETE (2g).
- Modify `apps/api/src/folders/routes.ts`: `?all=true` (2f), contents-summary (2b), recursive
  delete (2a), serialized move + 409 (2d, 2e).
- Modify `apps/api/src/folders/schema.ts`: list query schema.
- Create `apps/api/src/folders/subtree.ts`: `collectFolderSubtree(tx, orgId, projectId, folderId)`.
- Modify `apps/api/src/files/routes.ts`: in-transaction folder re-check (2c).
- Tests: `apps/api/tests/projects.test.ts`, `folders.test.ts`, new `folder-delete.test.ts`,
  `files.test.ts`.

Web
- Modify `src/components/ui/button.tsx`, `src/app/globals.css`, `src/app/layout.tsx`,
  `src/components/shell/Header.tsx`, `src/components/auth/SignupForm.tsx`.
- Create `src/components/ui/empty-state.tsx`, `src/components/ui/toast.tsx`,
  `src/app/organizations/[organizationId]/error.tsx`.
- Project route: `src/app/organizations/[organizationId]/projects/[projectId]/{layout,page,loading}.tsx`,
  `.../settings/page.tsx`; `src/components/projects/ProjectTabs.tsx`; modify `ProjectSettingsClient.tsx`.
- Files feature in `src/components/files/`: `FileBrowser.tsx` (table), `FolderActions.tsx`
  (new/rename/move/delete dialogs), `FileRowActions.tsx` (download/delete), `UploadPanel.tsx`,
  `use-uploads.ts` (hook); pure helpers `src/lib/files.ts` + `src/lib/files.test.mjs`.

---

### Task 1: Owner-only project edit and delete (2g)

**Files:** Modify `apps/api/src/projects/routes.ts`; Test `apps/api/tests/projects.test.ts`

**Interfaces:** Produces: `PUT /projects/:id` and `DELETE /projects/:id` return the helper's 403
for MEMBER.

- [ ] **Step 1: Write failing tests** in a new `describe("project owner-only actions")` block: create
  a second user with `createTestUser`, add as MEMBER via
  `prisma.organizationMember.create({ data: { organizationId: orgId, userId: member.userId, role: "MEMBER" } })`
  (pattern from `authorization.test.ts`), create a project as owner.
  - `member cannot update a project`: PUT `{ name: "x" }` with member cookies → `403`; GET as owner → name unchanged.
  - `member cannot delete a project`: DELETE → `403`; GET as owner → `200`.
  - `member can still create and view projects`: POST → `201`; GET list → `200`.
- [ ] **Step 2: Run** `DATABASE_URL="$TEST_DB_URL" npx vitest run tests/projects.test.ts` → the two 403 tests FAIL (200).
- [ ] **Step 3: Implement**: `verifyTenantAccess(request, userId, requiredRole?: Role)` forwards to
  `authorizeRequest(request, userId, requiredRole)`; PUT and DELETE pass `"OWNER"`.
- [ ] **Step 4: Run** the same command → all PASS (existing tests run as owner, still pass).
- [ ] **Step 5: Commit (on approval)** `feat(projects): restrict project edit and delete to owners`

### Task 2: List all folders and contents summary (2f, 2b)

**Files:** Modify `apps/api/src/folders/routes.ts`, `apps/api/src/folders/schema.ts`; Create
`apps/api/src/folders/subtree.ts`; Test `apps/api/tests/folders.test.ts`

**Interfaces:**
- Produces: `GET /projects/:projectId/folders?all=true` → `200 { folders: { id, name, parentId }[] }` ordered by name; `all` + `parentId` → `400`.
- Produces: `GET /projects/:projectId/folders/:folderId/contents-summary` → `200 { folderCount: number, fileCount: number }` (descendant folders excluding itself; files of any status in the subtree incl. itself); unknown/foreign → `404 { error: "Folder not found" }`.
- Produces: `collectFolderSubtree(tx: { $queryRaw: PrismaClient["$queryRaw"] }, organizationId: string, projectId: string, folderId: string): Promise<string[]>` returning the folder id and all descendant ids.

- [ ] **Step 1: Write failing tests**
  - `lists every folder with all=true`: root A, child B under A, grandchild C under B → response ids contain all three, each with `parentId`.
  - `rejects all=true combined with parentId` → `400`.
  - `summarizes a folder's contents`: A > B > C, two files in A and one in C (create via `POST .../files/upload-url` with `folderId`; add the `vi.mock("../src/storage/service", …)` block from `files.test.ts` to this file) → `{ folderCount: 2, fileCount: 3 }`.
  - `summary of another organization's folder is 404`: second owner + org + project + folder; request with first org header → `404`.
- [ ] **Step 2: Run** `DATABASE_URL="$TEST_DB_URL" npx vitest run tests/folders.test.ts` → new tests FAIL.
- [ ] **Step 3: Implement** `listFoldersQuerySchema` (`parentId?: uuid`, `all?: "true" | "false"`, strict), the `all` branch, `collectFolderSubtree` with a recursive CTE scoped by `"organizationId"` and `"projectId"` on both anchor and recursive part, and the summary route (tenant wrapper: `getTenantPrisma` via `access.tenantPrisma`, inside one `$transaction` so `$queryRaw` runs with RLS context; counts via `folder.count`/`file.count` on the returned ids).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit (on approval)** `feat(folders): list all folders and summarize folder contents`

### Task 3: Recursive folder delete with storage cleanup (2a)

**Files:** Modify `apps/api/src/folders/routes.ts`; Create test `apps/api/tests/folder-delete.test.ts`

**Interfaces:** Consumes `collectFolderSubtree` (Task 2), `lockForProjectDeletion`,
`uploadWindowClosesAt`, `storageBucket`, `createAuditLog`. Produces: `DELETE .../folders/:folderId` →
`200 { message: "Folder deleted", folderCount, fileCount }` (counts as in Task 2: descendants, files in subtree).

- [ ] **Step 1: Write failing tests** (storage mock as in `files.test.ts`; read DB state with `prisma` from `../src/db`):
  - `deletes subfolders and their files`: A > B, file f1 in A (completed via `getStoredObjectMetadata` mock), pending f2 in B, file f3 at root. Delete A → `200`, `folderCount: 1`, `fileCount: 2`; `prisma.folder.findMany({ where: { id: { in: [A, B] } } })` empty; `prisma.file.findMany` for f1, f2 empty; f3 still present.
  - `queues one cleanup job per deleted file`: `prisma.storageCleanupJob.findMany({ where: { storageKey: { in: [k1, k2] } } })` has 2 rows, each `nextAttemptAt` equals `uploadWindowClosesAt(file.createdAt)` (read `createdAt` before deleting), `organizationId` = org, `projectId` = project.
  - `writes one FOLDER_DELETED audit entry with counts`: `prisma.auditLog.findFirst({ where: { action: "FOLDER_DELETED", resourceId: A } })` has `metadata.folderCount === 1`, `metadata.fileCount === 2`.
  - `cannot delete another organization's folder`: → `404`; that folder and its file still exist; no cleanup job for its key.
- [ ] **Step 2: Run** `DATABASE_URL="$TEST_DB_URL" npx vitest run tests/folder-delete.test.ts` → FAIL (files survive with `folderId` null, no jobs).
- [ ] **Step 3: Implement** the delete as the spec's 2a steps 1–9, in a raw `prisma.$transaction` (pattern: `projects/routes.ts` DELETE). Keep the existing 401/400/404 responses.
- [ ] **Step 4: Run** this file and `tests/folders.test.ts` → PASS (existing "delete descendant folders" still passes).
- [ ] **Step 5: Commit (on approval)** `feat(folders): delete folder contents and queue storage cleanup`

### Task 4: Serialize moves with deletes; 409 on invalid move (2d, 2e)

**Files:** Modify `apps/api/src/folders/routes.ts`; Test `apps/api/tests/folders.test.ts`

**Interfaces:** Produces: `PUT .../folders/:folderId` with `parentId` set to itself or a descendant →
`409 { error: "A folder can't be moved into itself or one of its subfolders." }`.

- [ ] **Step 1: Write failing tests**
  - `rejects moving a folder into its own child`: A > B; PUT A `{ parentId: B }` → `409` with that exact error.
  - `rejects moving a folder into itself`: PUT A `{ parentId: A }` → `409`.
  - (Existing `should move a folder to the root` and `should rename a folder` keep passing.)
- [ ] **Step 2: Run** `DATABASE_URL="$TEST_DB_URL" npx vitest run tests/folders.test.ts` → FAIL (500).
- [ ] **Step 3: Implement**: when `parentId` is present in the body, run lookup + parent check + update in a raw tenant transaction that calls `lockForProjectDeletion(tx, orgId, projectId)` first. Catch the error whose Postgres code is `23514` (Prisma surfaces it on the raw driver error; match on the code, not the message) and return the 409. Name-only updates keep the current path. No new audit behavior.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit (on approval)** `fix(folders): serialize moves with deletes and return 409 on cycles`

### Task 5: Re-check the folder inside the upload transaction (2c)

**Files:** Modify `apps/api/src/files/routes.ts`; Test `apps/api/tests/files.test.ts`

- [ ] **Step 1: Write failing test** `returns 404 when the folder is deleted while the URL is signed`: create folder F; `vi.mocked(createUploadUrl).mockImplementationOnce(async () => { await prisma.folder.delete({ where: { id: F } }); return "http://localhost:9000/saas-files/test-upload"; })` (import `createUploadUrl` from the mocked module); POST upload-url with `folderId: F` → `404`, body error `Folder not found in this project`; `prisma.file.count({ where: { folderId: F } })` is 0.
- [ ] **Step 2: Run** `DATABASE_URL="$TEST_DB_URL" npx vitest run tests/files.test.ts` → FAIL (500).
- [ ] **Step 3: Implement**: inside the transaction, after `lockForFileCreation` and the project re-check, when `folderId` is set, `tx.folder.findFirst({ where: { id: folderId, projectId, organizationId } })`; if missing, return a sentinel and reply `404` with that error (mirror how the route already handles the project-gone case).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Run the whole API suite on the test DB** `DATABASE_URL="$TEST_DB_URL" npm test` → all PASS, including `db-privileges` (no grant changes expected; if it fails, stop and report, don't edit grants without approval).
- [ ] **Step 6: Commit (on approval)** `fix(files): re-check folder inside the upload transaction`

### Task 6: Web foundation: Button, font, tokens, header (F1, F2, F3, F7)

**Files:** Modify `src/components/ui/button.tsx`, `src/app/globals.css`, `src/components/shell/Header.tsx`

**Interfaces:** Produces Tailwind token utilities `bg-background text-foreground bg-card text-card-foreground bg-muted text-muted-foreground border-border border-input bg-primary text-primary-foreground ring-ring bg-destructive text-destructive text-success text-warning text-info` (values per `DESIGN.md` §2 table).

- [ ] **Step 1: Implement** `Button`: `const Comp = asChild ? Slot : "button"` with `Slot` from `@radix-ui/react-slot`; drop the `success` variant only if no caller uses it (`grep -rn 'variant="success"' src`); if callers exist, leave it (backlog #14).
- [ ] **Step 2: Implement** `globals.css`: `:root` variables for each token in `DESIGN.md` §2 using the hex of the listed Tailwind shade; map each in `@theme inline` as `--color-<name>`; `body { font-family: var(--font-sans); }`.
- [ ] **Step 3: Implement** `Header.tsx`: remove the search block and its imports; render `<NotificationBell />` without the `hidden md:flex` wrapper.
- [ ] **Step 4: Verify** `npm run lint` and `npm run build` in `apps/web` → both succeed. Manual: billing page "Manage subscription details" renders an `<a>` without a wrapping `<button>` (DevTools), header has no search box, bell visible at 375px.
- [ ] **Step 5: Commit (on approval)** `feat(web): design tokens, Geist body font, Button asChild, header cleanup`

### Task 7: EmptyState, workspace error boundary, toast (F4, F5)

**Files:** Create `src/components/ui/empty-state.tsx`, `src/components/ui/toast.tsx`,
`src/app/organizations/[organizationId]/error.tsx`; Modify `src/app/layout.tsx`

**Interfaces:**
- `EmptyState({ icon: LucideIcon, title: string, description?: string, action?: React.ReactNode, className?: string })`.
- `ToastProvider({ children })`; `useToast(): { toast(input: { title: string; variant?: "default" | "destructive" }): void }`. Container `role="status" aria-live="polite"`, auto-dismiss 4000ms, max 3 visible (oldest dropped), `motion-reduce:` on transitions, top-right ≥ `sm`, bottom otherwise.
- `error.tsx`: `"use client"`, props `{ error: Error & { digest?: string }; reset: () => void }` (check the Next 16 docs for the exact prop names), renders `EmptyState` with `ServerCrash`, title `Something went wrong`, description `We couldn't load this page. Try again.`, action `Button` "Try again" → `reset()`.

- [ ] **Step 1: Implement** the three components and mount `ToastProvider` around `children` in `app/layout.tsx`.
- [ ] **Step 2: Verify** lint + build succeed. Manual: temporarily throw in a workspace page → error boundary renders inside the shell; remove the throw.
- [ ] **Step 3: Commit (on approval)** `feat(web): EmptyState, workspace error boundary and toasts`

### Task 8: Signup form labels and kit controls (F6)

**Files:** Modify `src/components/auth/SignupForm.tsx`

- [ ] **Step 1: Implement**: `id="signup-email"` / `id="signup-password"` with matching `htmlFor`; raw inputs → `Input`, submit → `Button` (keep `type="submit"`, disabled/loading behavior, and `autoComplete="email"` / `"new-password"`).
- [ ] **Step 2: Verify** lint + build; manual: clicking "Email" focuses the field; signup still works.
- [ ] **Step 3: Commit (on approval)** `fix(web): label signup fields and use kit controls`

### Task 9: Pure file helpers with tests

**Files:** Create `src/lib/files.ts`, `src/lib/files.test.mjs` (no `@/` imports, no JSX, so `node --test` can load it)

**Interfaces (produced, used by Tasks 10–12):**
- `MAX_UPLOAD_BYTES = 100 * 1024 * 1024`
- `validateUploadFile(file: { name: string; size: number }): string | null` → `"{name} is empty"`, `"{name} is larger than 100 MB"`, `"{name} has a name longer than 255 characters"`, else `null`.
- `uploadMimeType(type: string): string` → `type || "application/octet-stream"`.
- `formatBytes(bytes: number): string` → `"0 B"`, `"1023 B"`, `"1 KB"`, `"1.5 MB"` (1024 base, one decimal, trailing `.0` dropped).
- `type FolderNode = { id: string; name: string; parentId: string | null }`
- `buildFolderOptions(folders: FolderNode[], movingId?: string): { id: string; name: string; depth: number; disabled: boolean }[]` — depth-first, siblings A–Z (`localeCompare`), `disabled` for `movingId` and its descendants.
- `sortEntries<T extends { name: string }>(items: T[]): T[]` A–Z with `localeCompare(undefined, { sensitivity: "base", numeric: true })`.

- [ ] **Step 1: Write failing tests** in `files.test.mjs`: each message above; a 255-char Unicode name (`"é".repeat(255)`) is valid and 256 is not; `uploadMimeType("")`; the four `formatBytes` values; tree A{B{C}}, D: order A, B, C, D with depths 0,1,2,0, and `movingId=B` disables B and C only; `sortEntries` puts `file2` before `file10`.
- [ ] **Step 2: Run** `node --test src/lib/files.test.mjs` (from `apps/web`) → FAIL (module missing).
- [ ] **Step 3: Implement** `src/lib/files.ts`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit (on approval)** `feat(web): file upload and folder tree helpers`

### Task 10: Project workspace route, tabs, settings, files view

**Files:** Create `projects/[projectId]/layout.tsx`, `loading.tsx`, `settings/page.tsx`,
`src/components/projects/ProjectTabs.tsx`, `src/components/files/FileBrowser.tsx`,
`src/components/files/FileRowActions.tsx`; Replace `projects/[projectId]/page.tsx`; Modify
`ProjectSettingsClient.tsx`.

**Interfaces:**
- Layout: fetches `GET /projects/:projectId`; 404 → `EmptyState` (`FolderKanban`, `Project not found`, the existing "doesn't exist or you don't have permission" sentence, link back to Projects); other errors throw to `error.tsx`. Renders `PageHeader` (title = name, description, breadcrumbs `Projects / {name}`) and `ProjectTabs`.
- `ProjectTabs({ organizationId, projectId })`: client, links `Files` → `/organizations/{o}/projects/{p}` and `Settings` → `.../settings`, `aria-current="page"` via `usePathname`.
- `page.tsx` (Files): `searchParams.folder`; fetch in parallel `GET .../folders?parentId=` (or none at root), `GET .../files?folderId=` (or `root=true`), and, when in a folder, ancestors by walking `GET .../folders/:id` `parent` up to root (comment: `shortcut: one request per level; add an ancestors endpoint if nesting gets deep`). Folder 404 → `EmptyState` "Folder not found" with link "Back to project root". Breadcrumbs `Projects / {project} / …ancestors / {folder}` passed to a second `PageHeader`-style breadcrumb row or to the layout via the files page (builder's choice; one `<h1>` per page).
- `FileBrowser({ organizationId, projectId, folderId: string | null, folders, files })`: client table per spec Part 4 (folders then files via `sortEntries`, `formatBytes` in mono, relative time with absolute `title`), toolbar slots for `NewFolderButton` and `UploadButton` (Tasks 11–12), empty state `This folder is empty`, long names `truncate` with `title`.
- `FileRowActions({ organizationId, projectId, file })`: `DropdownMenu` with Download (`GET .../download-url` → `window.location.assign(url)`; toast on error) and Delete (`ConfirmDialog`, `DELETE .../files/:id`, toast `File deleted`, `router.refresh()`).
- Settings page: `requireOrganizationAccess(organizationId)` → passes `canManage = role === "OWNER"` to `ProjectSettingsClient` (new prop `canManage: boolean`); when false, fields read-only, Save and Delete disabled, and the text `Only workspace owners can edit or delete projects.`

- [ ] **Step 1: Read** the Next 16 docs on layouts, pages (`params`/`searchParams` Promises) and `loading.tsx`.
- [ ] **Step 2: Implement** the files above.
- [ ] **Step 3: Verify** lint + build. Manual (dev API + web, dev data only through the UI): root and nested folder URLs render, breadcrumbs link back, download saves a file, delete removes it with a toast, member sees read-only settings, a foreign `?folder=` shows "Folder not found"; check 375px for no horizontal scroll with a 100-char folder name.
- [ ] **Step 4: Commit (on approval)** `feat(web): project workspace layout, files view and owner-gated settings`

### Task 11: Folder actions: new, rename, move, delete

**Files:** Create `src/components/files/FolderActions.tsx`; Modify `FileBrowser.tsx` to use it

**Interfaces:** Produces `NewFolderButton({ organizationId, projectId, parentId: string | null })` and
`FolderRowActions({ organizationId, projectId, folder: FolderNode, currentFolderId: string | null, ancestorIds: string[] })`. Consumes `buildFolderOptions` (Task 9), `?all=true` and contents-summary (Task 2), `useToast` (Task 7).

- [ ] **Step 1: Implement** with `Dialog` forms (label + `Input`, 1–100 chars, `maxLength={100}`, Enter submits, buttons disabled while pending, API error shown in an `Alert` inside the dialog):
  - New folder → `POST .../folders { name, parentId }`, toast `Folder created`.
  - Rename → `PUT { name }`, toast `Folder renamed`.
  - Move → on open fetch `?all=true`, list "Project root" + `buildFolderOptions(folders, folder.id)` indented by `depth`, disabled options unselectable; `PUT { parentId }`; 409 message shown in the dialog; toast `Folder moved`.
  - Delete → on open fetch contents-summary; `ConfirmDialog` with the spec copy; `DELETE`; toast `Folder deleted`; if `folder.id === currentFolderId` or in `ancestorIds`, `router.push` to the deleted folder's parent (`?folder={parentId}` or root), else `router.refresh()`.
- [ ] **Step 2: Verify** lint + build; manual: create A > B > C, move C to root, try moving A into B (disabled in list), delete A from inside B (lands at A's parent), confirm text shows the counts.
- [ ] **Step 3: Commit (on approval)** `feat(web): create, rename, move and delete folders`

### Task 12: Upload with progress, cancel, retry

**Files:** Create `src/components/files/use-uploads.ts`, `src/components/files/UploadPanel.tsx`;
Modify `FileBrowser.tsx` (Upload button + panel)

**Interfaces:**
- `type UploadItem = { id: string; file: File; status: "queued" | "uploading" | "completing" | "done" | "failed" | "cancelled"; progress: number; error?: string }`
- `useUploads({ organizationId, projectId, folderId }): { items: UploadItem[]; add(files: FileList | File[]): void; cancel(id: string): void; retry(id: string): void; remove(id: string): void; clearDone(): void }`
- Behavior per spec Part 5: `validateUploadFile` first (failed with its message, no request); sequential processing; per item `POST upload-url` (body `{ name: file.name, originalName: file.name, mimeType: uploadMimeType(file.type), size: file.size, folderId }`), XHR PUT with only `Content-Type`, progress from `upload.onprogress`, `POST complete { fileId }`. Errors: API `error` text; XHR network error → `Upload failed. Check your connection and retry.`; non-2xx PUT → `Upload was rejected by storage. Retry to get a new upload link.` Retry re-runs from upload-url. `beforeunload` handler while any item is `uploading`/`completing`/`queued`. When the queue drains: one `router.refresh()` and toast (`{n} files uploaded` or `{k} of {n} files uploaded`, destructive variant if `k === 0`).
- `UploadPanel({ items, onCancel, onRetry, onRemove, onClearDone })`: rows with name, `formatBytes`, `role="progressbar"` `aria-valuenow`/`aria-valuemin=0`/`aria-valuemax=100`, Cancel/Retry/Remove buttons with `aria-label`s including the file name.
- Upload button: `Button` that clicks a visually hidden `<input type="file" multiple>`; resets the input value after selection so the same file can be chosen again.

- [ ] **Step 1: Implement** the hook and panel; keep the XHR call in one small function `putFile(url: string, file: File, contentType: string, onProgress: (pct: number) => void): { promise: Promise<void>; abort(): void }` inside `use-uploads.ts`.
- [ ] **Step 2: Verify** lint + build. Manual against local Silo: upload 3 files incl. one with empty `type` (e.g. a file with no extension) and one 0-byte file (rejected without a request); watch progress on a ~50 MB file; cancel mid-upload; stop Silo (`docker compose stop minio` only with owner approval, otherwise use DevTools offline) to see the network error and Retry; leaving the page mid-upload prompts.
- [ ] **Step 3: Commit (on approval)** `feat(web): upload files with progress, cancel and retry`

### Task 13: Docs and roadmap

**Files:** Modify `CLAUDE.md`, `DESIGN.md`, `ROADMAP.md`

- [ ] **Step 1:** `CLAUDE.md` §5 "Atomic tenant writes" list: add "Folder deletion" and "Folder move"; §8 cleanup jobs: add folder deletion to the deletion paths that queue jobs; §3 Authorization: note project update/delete require OWNER.
- [ ] **Step 2:** `DESIGN.md` §6: replace the "Delete 'Drafts' and its 12 files?" wording and the "Upload incomplete" bullet with a pointer to the spec; mark backlog 1–5 done.
- [ ] **Step 3:** `ROADMAP.md` Phase 8: tick items that are verified (`[x]` only with tests/manual checks done; exit test stays `[ ]` until Phase 9), adjust the design-system item, update "Last updated".
- [ ] **Step 4: Final verification**: `DATABASE_URL="$TEST_DB_URL" npm test` in `apps/api`; `npm run lint`, `npm run build`, `node --test src/lib/files.test.mjs src/lib/safe-redirect.test.mjs` in `apps/web` → all pass; record results.
- [ ] **Step 5: Commit (on approval)** `docs: phase 8 contracts, design and roadmap`, including the spec and this plan.
