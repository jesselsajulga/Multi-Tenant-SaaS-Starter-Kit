# Phase 5 invitation emails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Invitations are emailed (Mailpit locally, any SMTP provider in production), with resend.

**Architecture:** `apps/api/src/email/` holds the nodemailer transport and the invitation email
builder; invitation routes send after their transaction commits; the web shows send state and a
Resend button; Mailpit runs in Docker locally and in CI.

**Tech Stack:** nodemailer, Fastify, Prisma (tenant transactions), Next.js 16, Playwright, Mailpit.

**Spec:** `docs/superpowers/specs/2026-12-17-phase-5-invitation-emails-design.md`

## Global Constraints
- No accept link or raw token in any log, error, audit entry or API response.
- Invitation saved before sending; send failure → 201 with `emailSent: false`.
- Env: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE`, `EMAIL_FROM`.
- Rate limit `invitationEmailRateLimit = { max: 20, timeWindow: "1 hour" }` on create and resend.
- API tests never send real email (no-network transport under `NODE_ENV=test` without `SMTP_HOST`).

## Review Focus
- Workspace name with `<script>` or `\r\nBcc:` → escaped in HTML, stripped from the subject.
- Resend on an accepted, revoked or other workspace's invitation → 409 / 404, no email.
- SMTP down → invitation exists, owner told, nothing sensitive logged.
- Old link after resend → rejected by `/invitations/verify`.
- Production without `SMTP_HOST` → API refuses to start (not silently dropping email).

---

### Task 1: Email module
**Files:** Create `apps/api/src/email/transport.ts`, `apps/api/src/email/invitation.ts`,
`apps/api/tests/email.test.ts`; Modify `apps/api/package.json` (nodemailer, @types/nodemailer).
- `sendEmail(msg: { to: string; subject: string; text: string; html: string }): Promise<void>`
- `assertEmailConfigured(): void` (throws in production without `SMTP_HOST`; called by `server.ts`)
- `invitationEmail(input: { workspaceName: string; inviterEmail: string; acceptUrl: string; expiresAt: Date }): { subject; text; html }`
- [ ] Failing tests: escaping, CR/LF stripped, link and expiry present, production assertion. → FAIL
- [ ] Implement; tests PASS. Commit.

### Task 2: Send on create
**Files:** `src/invitations/routes.ts`, `src/rate-limits.ts`, `tests/invitation-email-proof.test.ts`
(replace the two "simulated email" tests), new `tests/invitation-emails.test.ts`.
- [ ] Failing tests (mock `sendEmail`): one email to the invited address whose link verifies;
  `emailSent: true`; on rejection 201 + `emailSent: false` and no log contains the token. → FAIL
- [ ] Implement; remove the "Simulated Email" log; add rate limit. PASS. Commit.

### Task 3: Resend
**Files:** `src/invitations/routes.ts`, `tests/invitation-emails.test.ts`.
- `POST /organizations/:organizationId/invitations/:id/resend` → `{ emailSent }`
- [ ] Failing tests: token rotated (old rejected, new verifies), expiry reset, audit
  `MEMBER_INVITATION_RESENT`, 403 non-owner, 404 other workspace, 409 not pending. → FAIL
- [ ] Implement; PASS; full API suite on `saas_e2e`. Commit.

### Task 4: Web
**Files:** `components/team/InviteMemberModal.tsx`, `components/team/InvitationsList.tsx`, inbox and
notification clients as found.
- [ ] Invite modal handles `emailSent: false`; list shows expiry and Resend; verification-required
  message shown. Lint, build. Commit.

### Task 5: Mailpit, browser test, CI
**Files:** `docker-compose.yml`, `e2e/playwright.config.ts`, `e2e/tests/invitation-email.spec.ts`,
`.github/workflows/ci.yml`.
- [ ] Mailpit service; test API env `SMTP_HOST=localhost`, `SMTP_PORT=1025`.
- [ ] Browser test: invite → Mailpit API → open link → sign up → accept → member. Full suite. Commit.
- [ ] CI e2e job starts Mailpit (`docker run`).

### Task 6: Docs
- [ ] CLAUDE.md (env vars, Mailpit, no links in logs), ROADMAP Phase 5 items, `.env.example` lines.
