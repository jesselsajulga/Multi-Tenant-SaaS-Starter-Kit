# DESIGN.md: UI/UX system for the web app

The visual and interaction rules for `apps/web`. Read this before adding a page or component.
Written 2026-12-16 from an audit of the current code (17 pages, 60 components) and a
ui-ux-pro-max design-system pass. Backend authorization stays authoritative; nothing here is a
security boundary.

---

## 1. Direction

**Style: minimal, Swiss, neutral.** A work tool, not a marketing site: high-contrast neutral
surfaces, 1px borders, little shadow, one clear primary action per view, semantic color only for
status. This matches what the app already is; keep it.

**Layout pattern: app shell.** Sidebar + top bar + content. Data views follow
*toolbar (title, search/filter, primary action) → status strip if useful → table or grid → detail
(page, dialog or sheet)*. Optimize for scanning and keyboard use, not for conversion.

**Light mode only, for now.** Dark mode is not a goal. Do not add `dark:` variants piecemeal;
when it comes, it comes through tokens (section 2).

**Motion: subtle.** Color/opacity transitions of 150–200ms on hover and focus; dialogs and sheets
use Radix's enter/exit. No scroll reveals, no decorative animation. Respect
`prefers-reduced-motion` (Tailwind `motion-reduce:`) for anything that moves or spins.

### Decisions on the ui-ux-pro-max recommendation

The tool proposed a blue `#2563EB` primary with an orange `#EA580C` CTA accent and Plus Jakarta
Sans. **Not adopted:** the app already has a consistent neutral system (558 `zinc-*` uses vs 23
stray `blue-*`), and Geist is already loaded. Changing brand color and font is churn with no user
benefit. Adopted from it: the app-shell/table pattern, light-only, 4.5:1 contrast, visible focus,
reduced motion, and the pre-delivery checklist (section 8).

---

## 2. Tokens

### Current state

- `globals.css` defines only `--background` / `--foreground`. Every component uses raw Tailwind
  `zinc-*`, `red-*`, `green-*`, `amber-*`, `blue-*` classes.
- **Bug:** `body` sets `font-family: Arial, Helvetica, sans-serif`, so the loaded Geist font is
  never used except where a component adds `font-sans` (7 places).
- Recharts colors are hex literals in `usage-dashboard-client.tsx`.

### Target

Semantic CSS variables in `globals.css`, exposed to Tailwind through `@theme inline`, **valued
with today's zinc palette** so the switch causes no visual change. Components then use
`bg-primary`, `text-muted-foreground`, `border-border` and so on. New code uses tokens; old code
migrates when touched (no big-bang rewrite).

| Token | Value (Tailwind) | Use |
|---|---|---|
| `background` | `zinc-50` | App canvas behind cards |
| `foreground` | `zinc-900` | Body text |
| `card` / `card-foreground` | `white` / `zinc-900` | Cards, tables, dialogs |
| `muted` | `zinc-100` | Subtle fills, inputs in the top bar, hover rows |
| `muted-foreground` | `zinc-500` | Secondary text (meets 4.5:1 on white and zinc-50) |
| `border` / `input` | `zinc-200` | Dividers, card and input borders |
| `primary` / `primary-foreground` | `zinc-900` / `zinc-50` | Primary buttons, active states |
| `ring` | `zinc-950` | Focus rings |
| `destructive` | `red-600` | Delete, errors |
| `success` | `green-600` | Confirmed state (badges, toasts), not for buttons |
| `warning` | `amber-500` fill, `amber-800` text | Pending, expiring, limits |
| `info` | `blue-600` | Informational badges and notifications only |
| `chart-1..4` | zinc-900, blue-600, emerald-600, amber-500 | Recharts series |

Rules:

- **Blue is not a brand color.** Links are `text-foreground underline-offset-4 hover:underline`;
  primary buttons are `primary`. Blue appears only as `info`.
- **`zinc-400` is not a text color.** On white it is ~2.6:1 and fails WCAG AA. Use it for icons,
  placeholders and disabled states only; secondary text is `muted-foreground` (zinc-500).
- No hex in components. Charts read CSS variables.

### Typography

- Font: **Geist Sans** for UI, **Geist Mono** for IDs, timestamps, sizes and code. Fix `body` to
  `font-family: var(--font-sans)`.
- Scale in use (keep it): `text-2xl font-semibold tracking-tight` page title; `text-lg font-semibold`
  section/empty-state title; `text-sm` body and controls; `text-xs` metadata, table headers, badges.
- **Minimum 12px (`text-xs`).** Remove the 19 uses of `text-[10px]` / `text-[11px]`.
- Group labels in caps: `text-xs font-semibold uppercase tracking-wider text-muted-foreground`.

### Space, radius, elevation

- Spacing on the 4px grid. Page padding `p-4 md:p-8`; card padding `p-5`; gaps `gap-4` between
  cards, `gap-2` inside toolbars.
- Radius: `rounded-md` for controls, `rounded-lg` for cards and dialogs, `rounded-full` for
  avatars and pills. Avoid `rounded-xl`.
- Elevation: borders first. `shadow-sm` on cards and buttons, `shadow-lg` only on floating layers
  (dialog, dropdown, sheet, toast).

---

## 3. Layout and navigation

**Shell** (`components/layout/app-shell.tsx`, used by `organizations/[organizationId]/layout.tsx`):
`w-64` sidebar from `md`, `h-14` top bar, content in `max-w-6xl` with `p-4 md:p-8`. Mobile gets the
sidebar in a `Sheet` (`MobileNav`).

Findings to fix:

1. **Dead search box** in `Header.tsx`: it looks interactive and does nothing. Remove it until
   search exists.
2. **Notification bell is hidden below `md`**: mobile users never see notifications. Show it at
   all sizes.
3. **Sidebar group labels** (`WORKSPACE`, `WORK`, ...) are defined but not rendered, and icons repeat
   (`LayoutDashboard` for Dashboard and Usage, `FolderKanban` for Projects and Subscription).
   Render the labels; give each item its own icon (e.g. `BarChart3` for Usage, `Receipt` for
   Subscription). Type the icon as `LucideIcon`, not `any`.
4. Sidebar has no product mark at the top; add the app name/logo row at `h-14` to align with the
   top bar.

**Page header:** every in-workspace page starts with `PageHeader` (title, optional description,
breadcrumbs, actions). Today 7 pages hand-roll their `<h1>`, including dashboard, team,
feature flags and the project page. One `<h1>` per page, always from `PageHeader` inside the
workspace.

**Breadcrumbs:** `PageHeader` breadcrumbs for anything deeper than one level (project → folder).
Replace the "← Projects" back link on the project page with breadcrumbs.

**Deep links:** every view a user can be "in" has a URL (project, folder). Dialogs and sheets do
not need one.

---

## 4. Components

`components/ui` is a shadcn-style kit on Radix + `cva` + `cn`. **Use it; do not hand-roll
controls.**

| Need | Use | Notes |
|---|---|---|
| Action | `Button` | Variants: default, outline, secondary, ghost, destructive, link. Drop `success` (green buttons read as status, not action). |
| Text field | `Input`, `Textarea` | With a visible `<label htmlFor>`. Placeholder is an example, never the label. |
| Choice | `Select`, `RadioGroup`, `Checkbox`, `Switch` | |
| Status | `Badge` | Map statuses through one function per domain, like `notificationPresentation.ts`. |
| Inline message | `Alert` | Errors and warnings in context; not for success. |
| Confirm | `ConfirmDialog` | Every destructive action. Name the object and the action: "Delete 'Q3 report'?", buttons "Delete file" / "Cancel". |
| Modal task | `Dialog` | Create/rename forms. |
| Side panel | `Sheet` | Mobile nav; file details later. |
| Menu | `DropdownMenu` | Row actions ("⋯" trigger with `aria-label`). |
| Loading | `Skeleton` for layout, `Spinner` inside buttons | |
| Hint | `Tooltip` | Required on icon-only buttons alongside `aria-label`. |

Findings to fix:

1. **`Button` ignores `asChild`.** It destructures the prop but always renders `<button>`, so
   `<Button asChild><Link/></Button>` (billing, usage) renders a link inside a button: invalid
   nested interactive elements, and `asChild` leaks to the DOM. Fix with `@radix-ui/react-slot`
   (already installed): `const Comp = asChild ? Slot : "button"`.
2. **Hand-rolled forms bypass the kit:** `SignupForm`, `CreateProjectModal`,
   `ProjectSettingsClient`, `FeatureFlagManager` use raw `<input>` with `focus:ring-blue-500` and
   raw blue buttons. Switch to `Input` / `Button`.
3. **Unassociated labels:** `SignupForm` labels have no `htmlFor`/`id` (14 labels, 7 `htmlFor` app
   wide), so screen readers announce unnamed fields and clicking the label does nothing.
4. `Alert`'s destructive variant has stray `dark:` classes; remove with the token migration.

---

## 5. Patterns

### Page states (every data view has all four)

| State | Pattern |
|---|---|
| Loading | `loading.tsx` with `Skeleton`s shaped like the content. Exists for 3 routes; add for projects, project, team, billing, audit logs. |
| Empty | Icon in a `muted` circle, `text-lg` title, one sentence, one primary action. "No files yet. Upload one to get started." + Upload button. Members without permission get the sentence, no button. |
| Error | Same layout as empty, `ServerCrash` icon, what happened, a Retry action. Add a route `error.tsx` under `organizations/[organizationId]` (none exist) so a thrown fetch doesn't blank the page. |
| Not found | Same layout; "doesn't exist or you don't have access" (never reveal which). |

Factor the repeated empty/error block into one `EmptyState` component (icon, title, description,
action); it is copy-pasted across at least 6 files today.

### Feedback

- **Success is silent today.** There is no toast; creating, renaming or deleting just refreshes.
  Add a small toast (top-right desktop, bottom on mobile, `role="status"`, auto-dismiss ~4s, not
  for errors that need action). Use for completed actions: "Project created", "File deleted".
- Errors stay next to their cause: field errors under the field, form errors in an `Alert` at the
  top of the form, row errors in the row.
- Buttons doing async work: disabled + `Spinner` + verb in progress ("Deleting…"). Never a second
  submit.

### Forms

Visible label, helper text where needed, error below the field, validate on submit then on
change. Submit button names the outcome ("Create project", not "Submit"). Dialog forms: primary
action right, Cancel left; Enter submits; Escape cancels.

### Tables and lists

`card` container, `text-xs uppercase` header row in `muted-foreground`, `text-sm` rows, row hover
`muted`, actions in a trailing `DropdownMenu`. Timestamps relative with absolute in `title`
("3 hours ago" / full date). Mono for IDs and sizes. Six tables exist with slightly different
markup; extract a `DataTable` shell only when the files table becomes the seventh.

### Permissions in the UI

Hide what a role can never do (billing and admin nav for MEMBER, as today). Disable with a tooltip
reason what the role could do in another state ("Only owners can delete projects"). The API
enforces it regardless.

---

## 6. Project workspace (Phase 8)

How the file UI should look and behave, so Phase 8 starts from a decided design.

**Route and layout.** `projects/[projectId]` becomes the workspace; settings move to
`projects/[projectId]/settings`. The project layout shows `PageHeader` (project name, description,
breadcrumbs `Projects / {project}`), and a tab row: **Files** (default) · **Settings** (owner
actions inside). Folders are a query or path segment so a folder is deep-linkable:
`projects/[projectId]?folder={id}` (decide in the plan).

**Files view.**

```
PageHeader: Projects / Acme site / Designs            [New folder] [Upload]
──────────────────────────────────────────────────────────────────────────
Name                        Size      Uploaded          ⋯
▸ Drafts/                   —         2 days ago        ⋯
  logo.svg                  14 KB     3 hours ago       ⋯
  brief.pdf   [Uploading 42%  ▓▓▓▓░░░░]                 ✕
  old.zip     [Upload failed · Retry]                   ⋯
```

- Folders first, then files, both A–Z. Folder rows navigate; file rows' primary action is
  Download. Row menu: Download, Rename (folders), Move (folders), Delete.
- No folder tree in a second sidebar for v1: breadcrumbs plus folder rows cover navigation with
  less code. Revisit if nesting gets deep.
- Empty folder: EmptyState with Upload and New folder.

**Upload.**

- Button opens the native file picker (multiple). Drag-and-drop onto the table is an extra, never
  the only way (WCAG 2.5.7).
- Validate before requesting a URL: reject 0-byte files and files over the limit, with the file
  name in the message.
- Each upload is a row with a progress bar (`role="progressbar"`, `aria-valuenow`), cancel while
  running, Retry on failure. Progress needs `XMLHttpRequest` upload events (`fetch` has none).
- Follow the upload contract in CLAUDE.md: send the signed `Content-Type`, the `File` itself as
  the body, never set `Content-Length`.
- Unfinished uploads left by a closed tab stay hidden; the server expires them (Phase 8 decision,
  see `docs/superpowers/specs/2026-12-17-phase-8-project-workspace-design.md`).
- Toast on completion of a batch: "3 files uploaded".

**Delete.** `ConfirmDialog` naming the item. Folder delete is recursive and states what it
contains: "Delete 'Drafts'?" / "This deletes 3 folders and 12 files. This can't be undone." The
built version is specified in the Phase 8 design doc above, which supersedes this section.

**Permissions.** Mirror the API: show only actions the role may perform; disabled with a reason
where it helps.

---

## 7. Accessibility baseline

- Text contrast 4.5:1 (`muted-foreground` minimum); UI component edges 3:1.
- Visible focus on everything focusable (`focus-visible:ring-2 ring-ring`); never remove outlines
  without a replacement.
- Icon-only buttons: `aria-label` + `Tooltip`.
- Every input has a programmatic label.
- Status changes announced: toasts and upload progress in `role="status"` / progressbar.
- Keyboard: every action reachable without a mouse, including drag alternatives.
- `motion-reduce:` on spinners and transitions that move.
- Targets at least 32px on desktop (current `h-8`/`h-9` buttons pass), 44px for mobile-only
  controls.

---

## 8. Pre-delivery checklist (per page)

- [ ] Starts with `PageHeader`; one `<h1>`
- [ ] Uses tokens and `components/ui`; no hex, no stray blue, no `zinc-400` text, nothing under 12px
- [ ] Loading, empty, error and not-found states
- [ ] Success feedback for every mutation; errors next to their cause
- [ ] Destructive actions behind `ConfirmDialog` naming the object
- [ ] Labels, focus rings, `aria-label` on icon buttons, keyboard path
- [ ] Works at 375, 768, 1024, 1440px without horizontal scroll
- [ ] Role-aware actions match the API

---

## 9. Change backlog (from the audit)

Ordered by impact. Items 1–5 are done (Phase 8, 2026-12-17; the `success` Button variant stays,
it has callers). Item 12 is partly done (root description fixed).

| # | Change | Where | Size |
|---|---|---|---|
| 1 | `Button` `asChild` via `Slot` (fixes link-inside-button) | `ui/button.tsx` | XS |
| 2 | Body font Geist instead of Arial | `globals.css` | XS |
| 3 | Semantic tokens valued with current zinc | `globals.css` | S |
| 4 | `EmptyState` component; route `error.tsx` | new + `organizations/[organizationId]` | S |
| 5 | Toast for success feedback | new `ui/toast` | S |
| 6 | Signup labels `htmlFor`; raw inputs/buttons → kit | 4 components | S |
| 7 | Remove dead header search; show bell on mobile | `Header.tsx` | XS |
| 8 | Sidebar group labels, distinct icons, product mark | `Sidebar.tsx`, `MobileNav.tsx` | XS |
| 9 | `PageHeader` on the 7 hand-rolled pages | pages | S |
| 10 | `zinc-400` text → `muted-foreground`; `text-[10/11px]` → `text-xs` | 22 + 7 files | S |
| 11 | `loading.tsx` for remaining workspace routes | routes | S |
| 12 | Per-page `metadata` titles (all tabs read "Multi-Tenancy SaaS Starter Kit"); root description says "FastAPI", the API is Fastify | pages, `app/layout.tsx` | S |
| 13 | Chart colors from tokens | `usage-dashboard-client.tsx` | XS |
| 14 | Drop `Button` `success` variant | `ui/button.tsx` + callers | XS |
