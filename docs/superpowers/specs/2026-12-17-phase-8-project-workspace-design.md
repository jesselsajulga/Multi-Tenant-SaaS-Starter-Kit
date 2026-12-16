# Phase 8: Project workspace UI (design)

Date: 2026-12-17. Status: draft for owner approval. Reviewed by a builder check; its questions
are resolved in 2c–2g.
Related: `ROADMAP.md` Phase 8, `DESIGN.md` (UI rules; section 6 is superseded where this doc
differs), `CLAUDE.md` (storage, RLS and lock invariants).

## Intent

The files and folders backend (Phase 7) is done, but nobody can use it: `projects/[projectId]`
shows only settings. Phase 8 makes a project a workspace where a member manages its files
entirely in the browser: browse folders, upload, download, delete. Before that, a small UI
foundation from the `DESIGN.md` backlog, so the new screens do not copy the app's current
inconsistencies.

**Success:** a workspace member can create a folder tree, upload files into it with visible
progress, download them, and delete files and folders, with clear feedback and no data surprises.

## Goals

1. UI foundation (`DESIGN.md` backlog 1–5, plus two quick fixes).
2. Project workspace layout with Files (default) and Settings.
3. Folders: create, rename, move, delete (recursive, with storage cleanup).
4. Files: upload (progress, cancel, retry, validation), list, download, delete.
5. Loading, empty, error and not-found states on every new view.

## Non-goals

- Moving files between folders (the API has no endpoint for it).
- Drag-and-drop as a required interaction (allowed later as an extra, never the only way).
- Showing unfinished (`PENDING`) uploads left by a closed tab. Decided: they stay hidden; the
  server's expiry sweep removes them.
- Role-based file permissions. Decided: any workspace member may manage files and folders,
  matching the API. (Project edit and delete become owner-only: see 2g.)
- File preview, search, sorting controls, pagination, bulk select.
- Migrating old pages to the new tokens (later, when touched; `DESIGN.md` backlog 6–14).
- Browser (Playwright) tests: Phase 9, designed separately right after this.

## Anti-goals (would be a failure even if it works)

- Deleting a folder silently leaves its files behind or loses track of their storage objects.
- A folder delete racing an upload into that folder leaves an object no cleanup job knows about.
- Any change that weakens tenant isolation, RLS context, lock ordering or the upload contract.
- A second data-loading pattern in the web app.

## Constraints

- Upload contract (`CLAUDE.md` §8): send the signed `Content-Type` from `uploadHeaders`, the
  `File` itself as the body, never set `Content-Length`; reject 0-byte files; use
  `application/octet-stream` when `file.type` is empty. Max 100 MB (API schema).
- Every deletion path queues `StorageCleanupJob`s in the same transaction with
  `nextAttemptAt = uploadWindowClosesAt(createdAt)`.
- Lock order: organization, then project (`storage/lifecycle.ts`).
- `/projects/:id/...` routes take the organization from the `x-organization-id` header.
- Read the Next.js 16 docs in `apps/web/node_modules/next/dist/docs/` before route/layout work
  (`searchParams` and `params` are Promises).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **1 (picked)** | Server-rendered pages (`fetchWithSession`), current folder in the URL, small client components for actions calling `apiClient` then `router.refresh()` | Matches existing pages (`ProjectSettingsClient`, `CreateProjectModal`); auth stays server-side; deep links and back button for free. Folder switches cost a server round-trip. |
| 2 | One client-side file manager holding all state | Instant folder switches; much more state code and a second loading pattern. |
| 3 | Server Actions for mutations | Unused in the app; cookie forwarding by hand; uploads bypass them anyway. |

Owner picked 1.

Folder-delete behavior, owner picked **A: recursive delete with storage cleanup**, over B
(empty folders only) and C (keep today's behavior, where files silently move to the root).

## Design

### Part 1: UI foundation (first slice, no new screens)

| # | Change |
|---|---|
| F1 | `ui/button.tsx`: honor `asChild` with `@radix-ui/react-slot` (installed). Fixes the link-inside-button on billing pages. |
| F2 | `globals.css`: body font `var(--font-sans)` (Geist) instead of Arial. The only intended visual change. |
| F3 | `globals.css`: semantic tokens from `DESIGN.md` §2 (`background`, `foreground`, `card`, `muted`, `muted-foreground`, `border`, `input`, `primary`, `primary-foreground`, `ring`, `destructive`, `success`, `warning`, `info`) in `@theme inline`, valued with today's zinc so nothing else changes. New code uses them; old code is not migrated. |
| F4 | `ui/empty-state.tsx` (icon, title, description, optional action) and `organizations/[organizationId]/error.tsx` (client component, uses `EmptyState` with Retry via `reset`). |
| F5 | Toast: a small `ToastProvider` + `useToast()` in `components/ui/toast.tsx`, mounted in the root layout. `role="status"`, `aria-live="polite"`, auto-dismiss ~4s, stack of at most 3. No new dependency. |
| F6 | `SignupForm`: labels get `htmlFor`/`id`; inputs and button move to `Input`/`Button`. |
| F7 | `Header`: remove the non-functional search box; show `NotificationBell` at all sizes. |

### Part 2: API changes

**2a. Recursive folder delete** (`DELETE /projects/:projectId/folders/:folderId`, replaces the
current body). Raw `prisma.$transaction` with the established tenant pattern:

1. `SET LOCAL ROLE app_user;` and `set_config('app.current_tenant_id', orgId, TRUE)`.
2. `lockForProjectDeletion(tx, orgId, projectId)` (exclusive project lock). An upload into
   this folder either committed its `File` row first (and is collected below) or runs after and
   gets "Folder not found" (requires 2c).
3. Load the folder scoped to project and organization; 404 if missing.
4. Collect the subtree ids with a recursive CTE on `parentId` (scoped to project and org).
5. Collect `File` rows (any status) whose `folderId` is in the subtree: `storageKey`, `createdAt`.
6. `storageCleanupJob.createMany` for those files, `nextAttemptAt: uploadWindowClosesAt(createdAt)`,
   `skipDuplicates: true` (same shape as project deletion).
7. Delete those `File` rows explicitly (the FK is `SET NULL`, so they would otherwise move to the
   root).
8. Audit `FOLDER_DELETED` with metadata `{ name, projectId, parentId, folderCount, fileCount }`.
9. Delete the folder (subfolders cascade).

Response stays `200 { message: "Folder deleted" }`, plus `{ folderCount, fileCount }`.

**2b. Delete preview** `GET /projects/:projectId/folders/:folderId/contents-summary` returning
`{ folderCount, fileCount }` (subfolders excluding itself; READY and PENDING files), via the tenant
Prisma wrapper. Used only to word the confirm dialog; the delete itself recomputes. 404 for a
folder outside the project/tenant.

One `FOLDER_DELETED` audit entry with counts, not one per file (call made in design review;
matches `PROJECT_DELETED`, which records `fileCount`).

**2c. Upload into a deleted folder** (`POST .../files/upload-url`). Today the folder check runs
before the locked transaction, so an upload racing a folder delete reaches `file.create` with a
gone `folderId` and gets a 500 (FK violation; no object is orphaned because the URL is never
returned). Re-check the folder inside the transaction after `lockForFileCreation` and return 404
"Folder not found in this project". Test: folder deleted between check and create → 404.

**2d. Move serialized with delete** (`PUT .../folders/:folderId` when `parentId` changes). A move
takes only the trigger's lock today, so a folder moved into a subtree after the delete's CTE ran
would be cascade-deleted with its files falling to the root. The update runs in a raw transaction
with the tenant pattern and takes `lockForProjectDeletion` (org shared, then project exclusive)
before updating, the same lock as delete, so move and delete serialize. Lock order is unchanged:
lifecycle org → lifecycle project, then the trigger's own key inside the update, identically in
both paths. Rename-only updates may keep the current path.

**2e. Move errors.** The trigger rejects moving a folder into itself or a descendant with SQLSTATE
`23514`, which surfaces as a 500 today. Map it to `409 { error: "A folder can't be moved into
itself or one of its subfolders." }`. Test: move into own child → 409.

**2f. All folders for the Move dialog.** `GET /projects/:id/folders` returns one level only. Add
`?all=true` (not combinable with `parentId`, 400 if both) returning every folder in the project
with `id, name, parentId`, ordered by name; the client builds the tree. Test: nested folders all
returned; other tenant's project 404.

**2g. Owner-only project edit and delete** (owner decision in design review). Today any member
can `PUT /projects/:id` (name, description) and `DELETE /projects/:id`. Pass `"OWNER"` as
`requiredRole` to `authorizeRequest` in both routes (through `verifyTenantAccess`); a member gets
the helper's 403. Creating and viewing projects stay open to members. Tests: member PUT → 403,
member DELETE → 403 and project intact, owner both succeed. Web: the settings page receives the
role from `requireOrganizationAccess`; members see the fields read-only and the Delete button
disabled with "Only workspace owners can edit or delete projects."

**Tests** (API, guarded test DB per `CLAUDE.md`): nested delete removes subfolders and files and
queues one job per file with the right `nextAttemptAt`; files outside the subtree untouched;
another tenant's folder returns 404 and changes nothing; audit row written with counts;
contents-summary counts and 404. No new tables, so no RLS/grant migration; check whether
`app_user` already has `INSERT` on `StorageCleanupJob` and `DELETE` on `File` (it should, from
file deletion) and that `db-privileges` stays green.

### Part 3: Routes and layout (web)

```
organizations/[organizationId]/projects/[projectId]/
  layout.tsx        fetch project; PageHeader (name, description, breadcrumbs); tabs
  page.tsx          Files view; reads searchParams.folder
  loading.tsx       table skeleton
  settings/page.tsx today's ProjectSettingsClient (moved, unchanged behavior)
```

- Tabs: **Files** · **Settings**, as links with `aria-current`. Settings visible to all members;
  editing and deleting are owner-only (2g).
- Not found / error: `EmptyState` (replaces today's hand-rolled blocks).
- Current folder: `?folder=<uuid>`; absent means project root. Invalid or foreign id → API 404 →
  not-found `EmptyState` with "Back to project root".
- Breadcrumbs: `Projects / {project} / {ancestor…} / {folder}`. Ancestors come from walking
  `parentId` with `GET /projects/:id/folders/:folderId` per level (shortcut; depth is small. Add an
  ancestors endpoint if nesting grows).

### Part 4: Files view

```
Projects / Acme site / Designs                     [New folder] [Upload]
─────────────────────────────────────────────────────────────────────────
Uploads (2)                                                   [Clear done]
  brief.pdf   12.4 MB  ▓▓▓▓▓░░░ 58%                           [Cancel]
  old.zip     Upload failed: size mismatch                [Retry] [Remove]
─────────────────────────────────────────────────────────────────────────
Name                          Size        Uploaded             ⋯
[F] Drafts                    —           Dec 12               ⋯  Rename · Move · Delete
    logo.svg                  14 KB       3 hours ago          ⋯  Download · Delete
```
(`[F]` is the Lucide `Folder` icon.)

- Data: server page fetches `GET /projects/:id/folders?parentId=` and `GET /projects/:id/files`
  with `folderId` or `root=true`, in parallel.
- Order: folders A–Z, then files A–Z. Folder row click navigates; file row primary action is
  Download.
- Sizes human-readable in mono; times relative with absolute in `title`.
- Empty folder: `EmptyState` "This folder is empty" with Upload and New folder.
- Row actions in a `DropdownMenu` (trigger has `aria-label="Actions for {name}"`).

**Folder actions** (client components, `Dialog` forms, `apiClient` with `x-organization-id`,
toast on success, `router.refresh()`):
- New folder: name (1–100 chars), created in the current folder.
- Rename: same field, prefilled.
- Move: dialog listing the project's folders as an indented tree (`?all=true`, fetched on open;
  "Project root" first); the folder itself and its descendants disabled. Calls `PUT` with `parentId`.
- Delete: fetch contents-summary on open; `ConfirmDialog` "Delete 'Drafts'?" with
  "This deletes 3 folders and 12 files. This can't be undone." (or "This folder is empty.").
  Button "Delete folder". If the folder deleted is the current one or an ancestor, navigate to its
  parent.

**File actions:**
- Download: `GET .../download-url`, then `window.location.assign(url)` (the URL is signed as an
  attachment). Error toast on failure.
- Delete: `ConfirmDialog` "Delete 'logo.svg'?", button "Delete file".

### Part 5: Upload

- Upload button opens a hidden `<input type="file" multiple>`; uploads go into the current folder.
- Client validation per file before any request: size 0 → "is empty"; size > 100 MB → "is larger
  than 100 MB". Rejected files appear in the upload panel as failed with that reason.
- Per file, sequential (concurrency 1; shortcut, raise to 3 if users upload many small files):
  1. `POST .../files/upload-url` `{ name, originalName, mimeType, size, folderId }`, where
     `mimeType = file.type || "application/octet-stream"`.
  2. `XMLHttpRequest` `PUT` to the signed URL with only the `Content-Type` from `uploadHeaders`
     (the response also lists `Content-Length`; the browser sets that itself from the `File` body
     and forbids scripts from setting it), body `file`;
     `upload.onprogress` drives a `role="progressbar"` with `aria-valuenow`. Cancel = `xhr.abort()`.
  3. `POST .../files/complete` `{ fileId }`.
- States: queued, uploading (percent), completing, done, failed (message), cancelled. Retry restarts
  from step 1 (a new upload URL; the abandoned `PENDING` row expires server-side). Remove drops it
  from the panel.
- When the batch finishes: one `router.refresh()` and a toast "3 files uploaded" (or
  "2 of 3 files uploaded").
- Leaving the page mid-upload: `beforeunload` prompt while any upload is active.
- The panel lives in client state only; it is gone after navigation away (by design: decision B).

## Left to the builder

- Component file names and splits within `components/projects/` (or `components/files/`).
- The recursive CTE's exact SQL, and whether it lives in the route or a small helper.
- Toast implementation details (portal, positioning) within the rules above.
- Whether `apiClient` gets an optional `organizationId` for the ejection handler on `/projects`
  paths (today it only parses `/organizations/:id` paths): settle in the plan if cheap.

## Verification

- API: new tests above, existing `files`/`folders`/`db-privileges` suites green on the guarded test DB.
- Web: `npm run lint` and `npm run build` in `apps/web`.
- Manual: the flow in Success, at 375px and 1280px, keyboard only for one pass.
- Browser automation of the exit test: Phase 9.
