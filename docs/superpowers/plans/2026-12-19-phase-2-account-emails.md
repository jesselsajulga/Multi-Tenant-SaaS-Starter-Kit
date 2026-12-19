# Phase 2: email verification, password reset, password change

**Goal:** prove that password users own their address, and let them recover and change passwords.

**Decision (owner, 2026-12-19):** unverified users may sign in and work, with a banner. Sending
invitations and in-app invitations need a verified email.

**Changed (owner, 2026-12-19):** creating a workspace needs a verified email too. Accepting an
invitation by its emailed link verifies the address.

## Approaches considered

- **Limited access until verified (chosen):** nobody is locked out by a lost email or mail outage.
- Block sign-in until verified: stricter, but locks out existing password accounts.

## Design

- `User.emailVerifiedAt`; backfilled for users with an `Identity` (Google only links verified emails).
  It replaces "has an Identity" as the proof used by the invitation routes.
- `EmailToken`: SHA-256 hash only, one per user and purpose (a new link replaces the old one).
  `VERIFY_EMAIL` lasts 24 hours, `RESET_PASSWORD` 1 hour. Single use. No `app_user` access.
- **Verification needs a session for the same account.** Otherwise someone could register a
  victim's address and have the victim's click verify it.
- **Reset** proves ownership too: it sets the password, marks the email verified, deletes every
  session and token of that user, in one transaction.
- **Forgot password** answers the same, at the same speed, whether or not the account exists.
- **Change** needs the current password; keeps this session, deletes the others and any reset link.
- On first verification, invitations already pending for the address get their in-app notification.
- Links and addresses are never logged.

## Endpoints

| Route | Auth | Result |
|---|---|---|
| `POST /auth/verify-email` `{token}` | session | 200, 400 bad link, 401 |
| `POST /auth/verify-email/resend` | session | 200 `{emailSent}` |
| `POST /auth/forgot-password` `{email}` | none | always 200 for a valid email |
| `POST /auth/reset-password` `{token,password}` | token | 200, 400 bad link |
| `POST /auth/change-password` `{currentPassword,newPassword}` | session | 200, 400, 401 |

`GET /auth/me` also returns `emailVerified`.

## Tasks

- [x] API: migration, schema, `auth/email-tokens.ts`, `email/account.ts`, routes, rate limits
      (`tests/account-emails.test.ts` first, plus `db-privileges.test.ts`)
- [x] API: invitation create and resend require a verified owner; `hasVerifiedEmail` reads the column
- [x] Web: `/forgot-password`, `/reset-password`, `/verify-email`, `/account`, banner, menu link
- [x] Browser tests: `e2e/tests/account-emails.spec.ts`
- [x] `CLAUDE.md`, `ROADMAP.md`

## Not included

SSO account linking, changing the email address, account deletion, "your password was changed" email.
