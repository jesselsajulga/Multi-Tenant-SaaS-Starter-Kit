# Phase 5: invitation emails (design)

## Why
Invited people expect an email with a link, like any SaaS. Today nothing is sent: the API logs a
"Simulated Email" with the accept link, which only the developer can see, and which leaks a
token that grants acceptance into the logs.

## Goals
- Creating an invitation emails the invited address a link to accept it.
- Owners can resend a pending invitation (new link, new 7-day expiry).
- Locally every email lands in Mailpit (http://localhost:8025); nothing leaves the machine.
- The same code sends through any SMTP provider in production (settings only).
- A browser test proves the whole path: invite, open the email, click, accept.

## Non-goals
- Choosing the production provider (Phase 11).
- Sign-up verification and password reset emails (Phase 2, built on this sender next).
- Email for revoked invitations (owner's decision: none).
- Preventing duplicate pending invitations for the same address (resend covers the need).

## Anti-goals
- An accept link in any log, error, audit entry or API response.
- An invitation lost because email failed: the invitation is saved first; the owner can resend.
- Owner-controlled text (workspace name, inviter email) able to inject HTML or mail headers.

## Approaches (owner chose the first)
- **SMTP via `nodemailer`, Mailpit locally.** One code path for Mailpit and nearly every
  provider; switching provider is a settings change. One new package.
- A provider's HTTP API (e.g. Resend): no SMTP, but ties code to one vendor and makes local
  capture harder.
- Keep logging links in dev, real sending only in production: the dev path never tests sending.

## Design
**Sender** `apps/api/src/email/`:
- `sendEmail({ to, subject, text, html })`, nodemailer transport chosen once:
  `SMTP_HOST` set → SMTP (`SMTP_PORT`, optional `SMTP_USER`/`SMTP_PASS`, `SMTP_SECURE`);
  unset in production → the API refuses to start; unset with `NODE_ENV=test` → a no-network
  transport; unset in development → Mailpit at `localhost:1025`. From: `EMAIL_FROM`
  (default `"SaaS Starter <no-reply@localhost>"`).
- `invitationEmail({ workspaceName, inviterEmail, acceptUrl, expiresAt })` builds subject, text
  and HTML. HTML-escapes every value; strips CR/LF from the subject.

**Invitation routes** (`src/invitations/routes.ts`):
- Create: after the transaction commits, send the email to
  `${FRONTEND_URL}/invitations/accept?token=…`. Response adds `emailSent: boolean`. On failure:
  log `safeErrorSummary` only (no link, no address). Remove the "Simulated Email" log.
- New `POST /organizations/:organizationId/invitations/:id/resend`: OWNER only, PENDING only
  (409 otherwise, 404 if not in this workspace); in one tenant transaction rotate `tokenHash`,
  set `expiresAt` = now + 7 days, audit `MEMBER_INVITATION_RESENT`; then send. The old link stops
  working. Response `{ emailSent }`.
- Create and resend get a rate limit (`invitationEmailRateLimit`: 20 per hour), since each sends
  email to an address the caller chooses.

**Web**:
- Invite modal: on `emailSent: false`, says the invitation was created but the email failed and
  to use Resend.
- Pending invitations list: shows the expiry date and a Resend button with success and error
  states.
- Invitation inbox and notifications: show the API's `EMAIL_VERIFICATION_REQUIRED` message
  instead of a generic failure (check what is shown today first).

**Local and CI**:
- `docker-compose.yml`: Mailpit (`axllent/mailpit`, pinned tag), ports `127.0.0.1:1025` and
  `127.0.0.1:8025`.
- Browser tests: test API gets `SMTP_HOST=localhost`, `SMTP_PORT=1025`; the test finds the email
  through Mailpit's API (`/api/v1/search`) and opens its link. CI e2e job starts Mailpit with
  `docker run`.

## Tests
- Unit: `invitationEmail` escapes HTML, strips header newlines, includes link and expiry.
- API (sender mocked): create sends one email with a working token link and `emailSent: true`;
  send failure → 201, `emailSent: false`, and nothing logged contains the token; resend rotates
  the token (old one rejected by `/invitations/verify`), resets expiry, writes the audit entry;
  resend refuses non-owners (403), other workspaces' invitations (404), non-pending (409).
- Browser: owner invites a new address → email in Mailpit → link → sign up → accept → member.

## Left to the builder
- Email wording and HTML layout (plain, accessible, one button).
- Mailpit image tag.
