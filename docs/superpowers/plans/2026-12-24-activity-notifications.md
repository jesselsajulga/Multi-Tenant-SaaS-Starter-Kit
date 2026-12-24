# Activity Notifications and Email-only Invitations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Invitations and revokes reach people by email only; notifications tell workspace members what others did to projects, folders and files.

**Architecture:** Invitation notifications and the in-app accept/decline path are removed; the emailed token link is the only way to respond. Activity notifications are written after the action commits, through the root Prisma client, because RLS only lets `app_user` write its own notifications (same approach as `dispatchWorkspaceDeletedNotifications`). Repeated actions update one unread notification instead of adding rows.

**Tech Stack:** Fastify 5, Prisma 7, PostgreSQL 15, nodemailer, Next.js 16, Vitest, Playwright.

**Spec:** the design below (approved by the owner in chat, 2026-12-24).

## Design

| Event | Notification | Email |
|---|---|---|
| Invited | none (was: yes) | yes (unchanged) |
| Invitation revoked | none (was: yes) | **new** |
| Invitation accepted, member removed, workspace deleted | yes (unchanged) | none |
| Project or folder created or deleted | **new** | none |
| File uploaded or deleted | **new** | none |

This reverses the Phase 5 decision "Email for revoked invitations: none".

- Recipients: every current member of the workspace except the person who acted.
- Grouping: same action, person and place (project, or workspace for project events), while the
  recipient's notification is unread and less than 10 minutes old.
- Out of scope: renames, moves and edits; per-user notification settings; links from a
  notification to the project; the project activity timeline.

## Global Constraints

- No commit, push, branch or migration on the dev database without the owner's approval.
- Database tests run only against the marked test database: set `DATABASE_URL` on the command line.
- Never log an accept link, a recipient address or a raw driver error: use `safeErrorSummary`.
- Escape owner-chosen text in email HTML; no line breaks in subjects.
- A notification or email failure never fails or rolls back the action that caused it.
- No new dependency.

## Review Focus

1. Twelve files finishing at the same moment: one notification saying 12, not several (Task 3).
2. Deleting an upload that never finished: no notification, since nobody saw the file (Task 4).
3. Deleting a folder full of files: one folder notification, none per file (Task 4).
4. Revoking an invitation that already expired: no email, its link is already dead (Task 1).
5. Old invitation notifications already in the database: readable, with no buttons (Task 2).

---

### Task 1: Revoke by email, no invitation notifications

**Files:**
- Modify: `apps/api/src/email/invitation.ts`, `apps/api/src/invitations/routes.ts` (invite, revoke), `apps/api/src/auth/email-tokens.ts` (`markEmailVerified`), `apps/api/src/notifications/service.ts` (type union), `apps/api/src/members/routes.ts` ("Simulated Email" log line)
- Modify: `apps/web/src/components/team/InvitationsList.tsx`
- Test: `apps/api/tests/email.test.ts`, `invitation-emails.test.ts`, `notification-lifecycle.test.ts`, `notification-feed.test.ts`, `invitation-email-proof.test.ts`, `account-emails.test.ts`

**Interfaces:**
- Produces: `invitationRevokedEmail(input: { workspaceName: string; inviterEmail: string }): { subject: string; text: string; html: string }`. The revoke response gains `emailSent: boolean`.

- [ ] **Step 1: Write the failing tests** (reuse the mail mock in `invitation-emails.test.ts`)
  - Template: subject is `Your invitation to Acme was revoked`; a name of `<b>A</b>\r\nBcc: x` is escaped in the HTML and leaves no line break in the subject; no part contains `http`.
  - Revoke: 200, `emailSent === true`, one message to the invited address, including when that address has no account.
  - Mail failure: 200, `emailSent === false`, invitation is `CANCELED`, the log contains neither the address nor a link.
  - Expired pending invitation: revoke gives 200 with no message sent and `emailSent === false`.
  - Second revoke: 409, still one message in total.
  - Inviting or revoking a verified user, and verifying an email with an invitation pending: zero rows in `Notification` for that user.
- [ ] **Step 2: Run them and see them fail**
  Run: `DATABASE_URL="<test db>" npx vitest run tests/email.test.ts tests/invitation-emails.test.ts tests/notification-lifecycle.test.ts`
- [ ] **Step 3: Implement**
  - Email text: `{inviter} revoked your invitation to join the workspace "{workspace}". The link in the earlier email no longer works.`
  - Send after the revoke transaction commits, only when `expiresAt` is in the future.
  - Remove `createNotification` from invite, revoke and `markEmailVerified`, which then only sets `emailVerifiedAt`. Drop `MEMBER_INVITATION` and `WORKSPACE_INVITATION_REVOKED` from `NotificationType`.
  - Keep the `notification.updateMany` calls that mark old invitation notifications read.
  - Delete the "Simulated Email" log line: removal stays a notification.
  - `InvitationsList`: after a revoke with an unexpired invitation and `emailSent: false`, say `Invitation revoked, but the email could not be sent.`
- [ ] **Step 4: Update tests that expected the old notifications.** Lifecycle tests 1, 4 and 5 now assert there are none. Feed test 1 uses a `WORKSPACE_INVITATION_ACCEPTED` notification.
- [ ] **Step 5: Run the six test files; all pass.** Propose commit: `feat: tell people about revoked invitations by email, not in-app`

### Task 2: Remove the in-app accept/decline path

**Files:**
- Modify: `apps/api/src/invitations/routes.ts`: remove `GET /invitations/received`, `POST /invitations/:id/accept`, `POST /invitations/:id/decline`, then `hasVerifiedEmail` and `EMAIL_VERIFICATION_REQUIRED` if unused
- Modify: `apps/web/src/app/notifications/NotificationHistoryClient.tsx`, `apps/web/src/lib/notificationPresentation.ts`, `apps/web/src/lib/notifications.ts`, `apps/web/src/app/organizations/page.tsx`
- Delete: `apps/web/src/app/invitations/InvitationsInboxClient.tsx`
- Test: `apps/api/tests/invitation-email-proof.test.ts`, `invitation-inbox-rls.test.ts`, `notification-lifecycle.test.ts`, `account-emails.test.ts` (the four files that call these endpoints)

**Interfaces:**
- Consumes: Task 1 (nothing creates invitation notifications any more).
- Produces: accept and reject by emailed token are the only response endpoints.

- [ ] **Step 1: Write the failing test:** each of the three endpoints returns 404 for a signed-in, verified invitee, and the invitation stays `PENDING`.
- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement.** Remove the endpoints, the three client functions, the buttons and their handlers, and `isActionable`/`isPendingInvitationNotification`. Old invitation rows still show their icon and text. `/organizations` opens a user's only workspace without checking for pending invitations. Keep `WelcomeWorkspaceModal`: the emailed-link page uses it. Keep the `/invitations` redirect.
- [ ] **Step 4: Move the remaining tests to the token endpoints.** Keep every direct RLS check in `invitation-inbox-rls.test.ts`; the database policies do not change. Acceptance must still notify the inviter exactly once under concurrent calls.
- [ ] **Step 5: Verify.** The API test files pass; `npm run lint`, `npm run build` and web unit tests pass in `apps/web`; `invitations.spec.ts` and `invitation-email.spec.ts` pass in `e2e`. Propose commit: `refactor: respond to invitations only through the emailed link`

### Task 3: Activity notification service with grouping

**Files:**
- Modify: `apps/api/prisma/schema.prisma` (`Notification`), `apps/api/src/notifications/service.ts`
- Create: `apps/api/prisma/migrations/<timestamp>_notification_grouping/migration.sql`
- Test: create `apps/api/tests/activity-notifications.test.ts`

**Interfaces:**
- Produces:
  - `Notification.groupKey String?`, `Notification.itemCount Int @default(1)`, index `(userId, groupKey)`.
  - `type ActivityType = "PROJECT_CREATED" | "PROJECT_DELETED" | "FOLDER_CREATED" | "FOLDER_DELETED" | "FILE_UPLOADED" | "FILE_DELETED"`
  - `notifyActivity(log: FastifyBaseLogger, input: { type: ActivityType; organizationId: string; actor: { id: string; email: string }; itemName: string; container: { id: string; name: string } }): Promise<void>`; never rejects. `container` is the workspace for project events, otherwise the project.

- [ ] **Step 1: Write the failing tests**
  - Three members, one acts: the other two get one notification each, the actor none, a member of another workspace none.
  - Copy, one item: `ana@example.com uploaded "plan.pdf" to Website.`
  - Twelve concurrent `notifyActivity` calls: one row per recipient, `itemCount === 12`, message `ana@example.com uploaded 12 files to Website.`
  - A new row starts when the earlier one was read, is older than 10 minutes, or differs in type, actor or container.
  - A failing database call: resolves, and logs only a `safeErrorSummary`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** The migration only adds the two columns and the index; existing table grants and RLS cover them. In one root-client transaction: take `pg_advisory_xact_lock(hashtext(groupKey))`, read recipients from `OrganizationMember`, update their matching unread rows, `createMany` for the rest. `groupKey` is `{type}:{actorId}:{containerId}`.

  | Type | Title | One | Many |
  |---|---|---|---|
  | `PROJECT_CREATED` | Project created | `created the project "X" in W.` | `created N projects in W.` |
  | `PROJECT_DELETED` | Project deleted | `deleted the project "X" from W.` | `deleted N projects from W.` |
  | `FOLDER_CREATED` | Folder created | `created the folder "X" in P.` | `created N folders in P.` |
  | `FOLDER_DELETED` | Folder deleted | `deleted the folder "X" from P.` | `deleted N folders from P.` |
  | `FILE_UPLOADED` | File uploaded | `uploaded "X" to P.` | `uploaded N files to P.` |
  | `FILE_DELETED` | File deleted | `deleted "X" from P.` | `deleted N files from P.` |

- [ ] **Step 4: Run the new file plus `db-privileges.test.ts` and `rls.test.ts`; all pass.** Propose commit: `feat(api): grouped activity notifications`

### Task 4: Send activity notifications and show them

**Files:**
- Modify: `apps/api/src/projects/routes.ts` (create, delete), `apps/api/src/folders/routes.ts` (create, delete), `apps/api/src/files/routes.ts` (complete, delete), `apps/web/src/lib/notificationPresentation.ts`
- Modify: `CLAUDE.md` (sections 4 and 5), `ROADMAP.md` (Phases 4 and 5)
- Test: `apps/api/tests/activity-notifications.test.ts`; create `e2e/tests/activity-notifications.spec.ts`

**Interfaces:**
- Consumes: `notifyActivity` from Task 3.

- [ ] **Step 1: Write the failing API tests** through the real routes, with a second member
  - Each of the six actions gives the other member exactly one notification of its type.
  - Deleting a `PENDING` file gives none. Requesting an upload URL gives none.
  - Deleting a folder holding two files gives one `FOLDER_DELETED` and no `FILE_DELETED`.
  - A completion that returns 409 and a delete that returns 404 give none.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Await `notifyActivity` after the transaction commits, never inside it. Add an icon and badge per type (lucide `FolderPlus`, `FolderMinus`, `Upload`, `Trash2`), reusing the existing colors.
- [ ] **Step 4: Browser test:** a member creates a folder; the owner opens `/notifications` and sees the message; the member sees no notification for it.
- [ ] **Step 5: Update the docs.** `CLAUDE.md`: responding to an invitation needs the emailed link; activity notifications go out after commit through the root client. `ROADMAP.md`: tick the inbox clean-up and "Simulated Email" items, correct the "inline invitation actions" note, add this work.
- [ ] **Step 6: Full verification.** API suite against the test database, web lint, build and unit tests, all browser tests, then `ponytail:ponytail-review`. Propose commit: `feat: notify members about project, folder and file activity`

## Fit with Phase 3 (database logins)

Do this first. `notifyActivity` needs `SELECT` on `OrganizationMember` and `SELECT, INSERT, UPDATE` on `Notification` for the system login. The Phase 3 plan already grants both.
