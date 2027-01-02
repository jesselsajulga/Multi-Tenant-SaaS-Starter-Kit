# Roadmap: start to finish

**Goal:** a secure, complete multi-tenant SaaS starter kit (API + web app) that a developer can
clone, configure and deploy, with tenant isolation they can trust.

**Scope:** a *starter kit*: auth, workspaces, teams, billing, projects and files, done properly.
Product features (tasks, timelines, links) are optional extras, decided at the end.

Last updated 2027-01-02. Reviewed 2026-12-16 against the code, 54 commits (2026-08-22 → 2026-12-09), 29 migrations,
49 API routes and 17 web pages. Status: `[x]` done and verified, `[~]` partly done, `[ ]` not started.

---

## How to work through it

**Definition of done** (an item is `[x]` only when all hold):

1. Works end to end through the UI if it has one, not only the API.
2. Tests fail when it breaks: API tests for logic and authorization; a browser test for user
   flows (once Phase 9 exists).
3. New tables: RLS, migration grants, and an entry in `tests/db-privileges.test.ts`.
4. Migrations applied to dev and green in CI on a fresh database.
5. `CLAUDE.md` / docs updated if a contract or invariant changed.
6. Committed as a reviewable commit.

**Rules of the road:** tests never run against the dev database unguarded (see CLAUDE.md);
security fixes come before features that build on them; one phase at a time.

**You are here:** Phases 2, 3, 8 and 9 done; Phase 5 emails done (Mailpit locally) → next: pick from the open items below.

---

## Phase 0 — Secure the work (do first, small)

Everything since commit `df96902` is uncommitted: the files feature, storage, worker, two security
passes and the privilege migration. One accident loses it.

- [x] Add to `.gitignore`: `*.dump` (the DB dump in `apps/api` holds user data and password hashes),
      `graphify-out/`, `.serena/`, `Modelfile`, `.guardrails/`; `.claude/` rules stay in the repo
- [x] Commit in logical slices: gitignore, project description UI, storage, security, privileges,
      docs (`d1ebce8`..). Intermediate commits are not each build-checked; the final state is tested
- [x] Pick one package manager for `apps/web`: npm (`pnpm-lock.yaml` is ignored as a stray)
- [x] Push and confirm CI is green (API tests, `db-privileges`, storage integration suites):
      run 49791230545 on `8633ac3` passed
- [x] Decide on dev DB leftovers: kept as is (2026-12-16). All files and cleanup jobs belong to
      `@example.com` test workspaces; SQL deletes would orphan Silo objects and a DB rebuild would
      break the bucket ownership marker

## Phase 1 — Foundation and tooling

- [x] Two-app layout: Fastify 5 API, Next.js 16 / React 19 web
- [x] PostgreSQL 15 + Prisma 7 (`adapter-pg`), Docker Compose for local services
- [x] CI: installs, migrates a fresh DB with `app_user`, builds both apps, runs API tests
- [x] Seed script for test accounts
- [x] CI: lint and test the web app: lint blocks on errors (all 50 cleared), `src/lib/*.test.mjs` run
- [ ] Regenerate the app lockfiles: CI's newer npm finds `@emnapi/*` missing from
      `apps/api/package-lock.json`, so `npm ci` fails there; CI uses `npm install` for now
- [ ] CI: build the Dockerfiles (they exist but nothing builds or runs them)
- [x] Align Node versions: CI on Node 24, like local

## Phase 2 — Identity and sessions

- [x] Register, login, logout, `/auth/me`; Argon2id hashing
- [x] Opaque session tokens stored hashed; HttpOnly, SameSite=Lax cookie
- [x] Google SSO with state + PKCE; verified-email requirement; email normalization
- [x] Rate limiting on login, register and invitation token routes
- [x] Open-redirect protection on login/signup return paths
- [x] Email verification at password sign-up: unverified users cannot create a workspace,
      invite or see in-app invitations; banner with resend; the link needs a session for the same account
      (`tests/account-emails.test.ts`, browser `account-emails.spec.ts`)
- [x] Password reset by email (signs out every session) and password change on `/account` (signs out
      the others); same tests
- [x] Email the user when their password changes or is reset: no token, no cooldown, sent after saving
      (`tests/account-emails.test.ts`, browser `account-emails.spec.ts`)
- [x] Cooldown on verification and reset emails: one of each per account every 5 minutes, whatever the
      IP (`tests/account-emails.test.ts`, browser `account-emails.spec.ts`)
- [x] SSO account linking: a password user connects Google from `/account` with their password; same,
      verified address only (`tests/sso-linking.test.ts`, browser `account-emails.spec.ts`;
      confirmed with a real Google account). Disconnecting is not offered
- [x] Show SSO and auth errors on the login page: every failed Google callback redirects to
      `/login?error=<code>` (cancelled, failed, account exists, email not verified) instead of a JSON
      page; the page shows a message only for known codes (`tests/sso-callback.test.ts`,
      `sso-errors.test.mjs`, browser test in `auth.spec.ts`)
- [x] Expired session cleanup: every sign-in (password or Google) deletes all expired sessions, no job
      needed; simultaneous requests with one expired session get 401, not 500; lifetime reviewed, kept at
      a fixed 7 days (`tests/auth.test.ts`, `tests/sso-nonce.test.ts`)
- [x] OIDC nonce validation (`tests/sso-nonce.test.ts`; confirmed with a real Google sign-in)

## Phase 3 — Multi-tenancy core

- [x] Organizations, memberships, OWNER/MEMBER roles, server-side authorization helpers
- [x] PostgreSQL RLS on tenant tables; `getTenantPrisma` / `getUserPrisma`; raw `app_user` transactions
- [x] Least-privilege `app_user` grants, column-restricted `User` / `Organization`, regression test
- [x] Workspace create, switch, update, multi-phase deletion with Stripe cancel and cascade
- [x] Cross-tenant tests (tenancy, security, inbox RLS suites)
- [x] Atomic tenant writes: project, folder, file and invitation changes commit with their audit entry
      (`tests/atomic-writes.test.ts`)
- [x] API connects as non-superuser logins: `app_tenant` for workspace data, `app_system` for auth,
      webhooks, deletion and the worker, with only the grants each uses.
- [x] `app_user` can no longer read `User` or `Organization` (access removed instead of adding row
      policies; the invitation list reads senders through `prisma`)
- [x] Billing routes read and create a workspace's `Subscription` through `tenantPrisma`
- [x] Drop `app_system`'s unused INSERT on `Subscription` (same migration)
- [x] `requeue-storage-cleanup-jobs.ts` requires a matching `--database`, as the claim script does

## Phase 4 — Team, invitations, notifications

- [x] Invite, verify, accept/decline, revoke; owner removes members; self-leave
- [x] Acceptance requires proof of email ownership (token or verified Google sign-in)
- [x] Direct member-add endpoint removed; invitations are the only way in
- [x] Notification feed with pagination and unread counts; invitations are answered only through the
      emailed link
- [x] Activity notifications: members hear about projects, folders and files that others create,
      upload or delete; repeats within 10 minutes are grouped (`tests/activity-notifications.test.ts`)
- [x] Invitation email replaces the simulated log line (Phase 5); the accept link is never logged

## Phase 5 — Email delivery (new; blocks production invitations)

- [x] Email sender (`src/email/`, nodemailer over SMTP): Mailpit in dev (`docker-compose.yml`,
      inbox at http://localhost:8025), any SMTP provider in prod; production refuses to start
      without `SMTP_HOST`. Choosing the production provider is left to Phase 11
- [x] Invitation emails with the token link and expiry date; Resend (new link, fresh 7 days,
      old link dead); send failure keeps the invitation and the UI says so; rate limited
      (`tests/invitation-emails.test.ts`, `email.test.ts`, browser `invitation-email.spec.ts`)
- [x] Verification and password-reset emails (Phase 2)
- [x] Invitation errors: accept/decline already show the API's `EMAIL_VERIFICATION_REQUIRED`
      message; no live page hides invitations from unverified accounts
- [x] Revoked invitations send an email (`tests/invitation-emails.test.ts`)
- [x] Member removal no longer logs a "Simulated Email" line; the member gets a notification
- [x] In-app inbox, accept and decline removed (`/invitations` still redirects to `/notifications`)
- [ ] Review follow-ups (2026-12-24): "Revoked, but the email could not be sent" closes after 2 s, easy to
      miss; `dispatchWorkspaceDeletedNotifications` logs the raw error; the old scripts
      `scripts/verify-3user-e2e.ts`, `scripts/verify-multi-type.ts` and `test-accept-invitation.ts` in
      `apps/api` call removed endpoints
- [ ] Review follow-ups (deferred): an old link can still be accepted at the instant of a resend;
      production does not validate `EMAIL_FROM`; send/resend rate limits are per IP, not per user;
      every row's Resend button has the same accessible name; `e2e/README.md` does not mention
      Mailpit; a slow mail-server DNS lookup can hold a request up to 30 s
- [ ] Decide: owner-chosen workspace names appear in the email (escaped), so an owner could write
      misleading text there

## Phase 6 — Audit, flags, billing

- [x] Renaming a workspace and creating, changing or deleting a feature flag write an audit entry,
      saved together with the change
- [x] Append-only audit log (trigger-protected), owner audit page
- [x] Per-organization feature flags with admin page
- [x] Stripe checkout and portal; webhook signed, idempotent, order-safe at pinned API version
- [x] Billing pages: overview, subscription, usage
- [~] Usage metering: indexing and searching documents record `AI_TOKENS`; aggregation and the Stripe
      meter sync exist but nothing calls them yet
- [x] Checkout success/cancel and portal return URLs: were `/billing` (no such page) on port 5173;
      now `/organizations/:id/billing` on `FRONTEND_URL`, fallback port 3000 (unit-tested; the real
      Stripe redirect is checked in the test-mode run below)
- [ ] Plan limits and entitlements (connect plans to feature flags / quotas)
- [ ] Stripe test-mode end-to-end run (checkout → webhook → UI shows plan)

## Phase 7 — Projects and file storage backend

- [x] Projects CRUD with descriptions; folders with scope triggers
- [x] Presigned uploads (signed size and type), completion check, forced-download URLs
- [x] File deletion, upload expiry, cleanup queue, worker, reconciliation, bucket ownership marker
- [x] Advisory-lock ordering, lease rules, sanitized storage errors, graceful shutdown
- [x] Silo CORS restricted to the frontend origin
- [ ] Run the worker in dev once on purpose (it has never processed the queued jobs)
- [ ] Storage ownership recovery procedure after a DB restore

## Phase 8 — Project workspace UI (done)

- [x] UI/UX design system: `DESIGN.md`; backlog 1–5 built (Button `asChild`, Geist, tokens,
      `EmptyState` + workspace `error.tsx`, toasts); `apiClient` no longer breaks bodiless DELETEs
- [x] Project workspace layout: Files and Settings tabs, `?folder=` deep links, breadcrumbs. Lint/build
      green; checked by hand in the browser
- [x] Project contents: create/rename/move/delete folders (breadcrumbs instead of a tree). API:
      recursive delete with cleanup jobs, moves locked against deletes, 409 on cycles, `?all=true`,
      contents summary, all tested. Checked by hand in the browser. Moves stay within one project
      (a database trigger forbids cross-project moves); long names now wrap in dialogs and the
      Move destination list
- [x] Upload: signed `Content-Type` only, `File` as body, progress, cancel, retry, 0-byte/100 MB/
      255-char checks (unit-tested); upload into a deleted folder now 404 (tested). Checked by hand
      against Silo
- [x] File list, download, delete; loading, empty and error states. Checked by hand. A folder deleted
      while someone is viewing it now shows "Folder not found" instead of crashing
- [x] Permission-aware actions: project edit/delete owner-only in the API (tested) and the
      settings UI; files and folders open to all members by decision
- [x] Exit test: a user manages a project's files entirely in the browser
      (`e2e/tests/project-files.spec.ts`: folders create/rename/move/delete; upload, download with
      content check, delete; long names; folder deleted while a member views it)

## Phase 9 — Browser testing

- [x] E2E harness: Playwright in `e2e/`, own API (4100) and web (3100) on database `saas_e2e` and
      bucket `saas-e2e`; a guard refuses unmarked, dev database or dev bucket (unit-tested, and
      refusal of an unmarked database checked live). Full suite passes twice in a row
- [x] Flows: sign up/in and wrong password (`auth.spec.ts`), create workspace (`workspace.spec.ts`),
      invite + accept by link and wrong account refused (`invitations.spec.ts`), project files
- [x] Tenant isolation in the browser: user B opening A's workspace, project or folder URL is sent to
      the picker and sees none of A's names (`isolation.spec.ts`)
- [x] Run in CI: `e2e` job with its own Postgres service (`saas_e2e`, marked) and a throwaway Silo
- [x] Project page no longer throws "Failed to load files/project" when a non-member opens it: the
      project layout treats 403 like not found and the page renders nothing (the isolation test's
      server log went from 8 error lines to 0)

## Phase 10 — Workspace administration and account UI

- [~] Team page, settings, notifications exist; review against the new invitation rules
- [~] Account settings: `/account` with password change done; profile and account deletion left
- [~] Member and invitation management polish: resend and expired labels done (Phase 5); pending
      list and error review left
- [ ] Remove dev leftovers: `/test-modal` page, ad-hoc `test-*.ts`, `clear.ts`, `verify-*` scripts
      (keep only what is documented)

## Phase 11 — Production gate (nothing ships to real users before this)

- [x] Phase 3 database roles done (no superuser connection)
- [ ] Frontend security headers (CSP, frame-ancestors, referrer policy)
- [ ] Trusted proxy config; shared rate-limit store for more than one API instance
- [~] Dependency audit: known alerts in both apps fixed 2027-01-02 (Next.js 16.5.3, Fastify 5.12.10, Prisma 7.10.1).
      `effect` and `mysql2` are overridden in `apps/api` because Prisma 7 pins vulnerable versions; drop the overrides
      when it no longer does. CI audits packages and scans for secrets.
      Left: remove unused deps (`@fastify/multipart`)
- [ ] Production config: secure cookies, `FRONTEND_URL`, Stripe live keys, S3 bucket + CORS per env
- [ ] Deployment and rollback procedure; migrations in the deploy pipeline
- [ ] Backups with a tested restore (including storage ownership marker handling)
- [ ] Monitoring, alerts, structured logs (no secrets), worker health
- [ ] Full regression: API, E2E, isolation, Stripe test mode, accessibility, responsive,
      query performance review

## Phase 12 — Documentation and release

- [ ] README: accurate features (add files/storage, drop unwired usage claims), setup, env vars
- [ ] Architecture and security model (tenant isolation, roles, RLS, grants, storage lifecycle)
- [ ] Operations guide: worker, cleanup jobs, bucket ownership, migrations, backups
- [ ] Deployment guide
- [ ] Changelog and tagged release

## AI — tenant-aware document search and answers

Invite-only: AI works only in workspaces the operator approves. Design and plan in `docs/superpowers/`.

- [~] AI 1, documents and search: indexing worker, search by meaning and keyword, search page, file status.
      Tested with a stand-in for Voyage AI. Left: measure quality with the real service
      (`npm run eval:search`, target 90%), one real PDF on dev, CI run
- [ ] AI 2, answers with citations: spending limits per workspace, cost records, answer evaluation
- [ ] AI 3, invite-only launch (needs the Phase 11 production gate)
- [ ] AI 4, read-only tool calling
- [ ] AI 5, wider evaluation and monitoring
- [ ] File status updates by itself (now: reload the page)
- [ ] `npm run build` of the API from the normal Windows shell makes a server that cannot start (the
      `import.meta` patch is not applied; Linux, CI and Git Bash are fine)

## Optional — product features (decide before building)

They turn the kit into a product. Build only those the kit should demonstrate.

- [ ] Project activity timeline (can reuse the audit log)
- [ ] Tasks and task management
- [ ] External links and project references
- [ ] Member collaboration features

---

## Order at a glance

```
0 Secure the work
1–7 Foundation … storage backend        (done; open items fold into later phases)
8 Workspace UI  +  9 Browser tests      ← next
5 Email delivery
10 Admin and account UI
11 Production gate
12 Docs and release
AI 1–5                                  ← now: AI 1
Optional features
```
