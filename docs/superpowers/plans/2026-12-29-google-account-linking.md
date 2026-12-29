# Google Account Linking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a signed-in password user connect Google from `/account`.

**Architecture:** A password-checked POST starts the existing Google flow with the user's ID added to
`sso_state`. The shared callback sees that ID and links the identity instead of signing in.

**Tech Stack:** Fastify 5, Prisma 7, google-auth-library, Next.js 16, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-29-google-account-linking-design.md`

## Global Constraints

- No migration, grant or dependency. `app_system` already has `SELECT, INSERT` on `Identity`.
- API tests run only with `DATABASE_URL` set to the marked test database, and never contact Google.
- Never log the code, state, nonce, tokens, password or email.
- No commit or push without the owner's approval.

## Review Focus

- The user signs out, or another user signs in, before Google returns: nothing is linked.
- The user cancels at Google: back on `/account` with a message, not on `/login`.
- The same Google account is connected twice: succeeds, with one `Identity` row.
- The Google address differs only in letter case: accepted.
- An ordinary Google sign-in still never links to an existing password account.

---

### Task 1: API

**Files:**
- Modify: `apps/api/src/auth/sso/routes.ts`, `apps/api/src/auth/sso/sso.ts`,
  `apps/api/src/auth/schema.ts`, `apps/api/src/auth/routes.ts` (`GET /auth/me`)
- Create: `apps/api/tests/sso-linking.test.ts`

**Interfaces (produces):**
- `POST /auth/sso/:provider/link`, body `{ currentPassword: string }`, `changePasswordRateLimit`.
  `200 { url }` and the `sso_state` cookie with `linkUserId` added. Errors: `401`; `404` unknown
  provider; `400` for a missing or wrong password ("Current password is incorrect"), no password
  ("This account has no password yet. Set one with a reset link.") or an unverified email
  ("Verify your email first.").
- `linkIdentityToUser(profile: IdentityProfile, providerName: string, userId: string): Promise<void>`
  in `sso.ts`; throws `IDENTITY_IN_USE`, `EMAIL_NOT_VERIFIED` or `EMAIL_MISMATCH`.
- Callback with `linkUserId`: success goes to `/account`; failure to `/account?error=<code>` with
  `sso_cancelled`, `sso_failed`, `email_not_verified`, `google_email_mismatch` or `google_in_use`.
- `GET /auth/me`: `user.googleConnected: boolean`.

- [ ] **Step 1: Write the tests** in `sso-linking.test.ts`, faking only `OAuth2Client`'s `getToken` and
  `verifyIdToken`, as `sso-nonce.test.ts` does. Every refusal also asserts no new `Identity` row.
  - Start: each error above; success returns a Google URL whose state and nonce equal the cookie's.
  - Callback success, with the Google address in different letter case: location is `/account`, one
    `Identity` row, no new session cookie, `googleConnected` goes from `false` to `true`, and an
    ordinary Google sign-in then opens the same user.
  - Connecting the same Google account again: `/account`, still one row.
  - Callback refusals: different address; address not verified by Google; account email no longer
    verified; identity owned by another user; signed out; signed in as another user; wrong state;
    wrong nonce; cancelled.
  - Ordinary sign-in with an existing password account's address: still
    `/login?error=account_exists_requires_linking`.
- [ ] **Step 2: Run them.** In `apps/api`: `DATABASE_URL="<test db>" npx vitest run tests/sso-linking.test.ts`.
  Expected: the linking tests FAIL (404 on the new route); the ordinary sign-in refusal passes.
- [ ] **Step 3: Implement.** Move the state, nonce, PKCE and cookie code from the start route into one
  local helper used by both start routes: `beginSso(reply, ssoProvider, provider, linkUserId?): Promise<string>`,
  returning the URL. In the callback, read the cookie before the first failure so every failure
  picks the right page, and compare `authenticateRequest(request)`'s user with `linkUserId` before
  exchanging the code. `linkIdentityToUser` checks identity ownership first, then both verified
  flags, then the normalized address.
- [ ] **Step 4: Run** the new file with `sso-nonce`, `sso-callback`, `sso-identity`, `auth`,
  `account-emails` and `rate-limit` tests, then `npm run build`. Expected: PASS.

### Task 2: Account page, login message and docs

**Files:**
- Create: `apps/web/src/app/account/ConnectGoogleForm.tsx`
- Modify: `apps/web/src/app/account/page.tsx`, `apps/web/src/lib/auth.ts` (`User.googleConnected: boolean`),
  `apps/web/src/lib/sso-errors.ts`
- Test: `apps/web/src/lib/sso-errors.test.mjs`, `e2e/tests/account-emails.spec.ts`
- Docs: `CLAUDE.md` section 4, `ROADMAP.md`

**Interfaces:**
- Consumes: the route, codes and `googleConnected` from Task 1.
- Produces: `linkErrorMessage(code: string | string[] | undefined): string | null` in `sso-errors.ts`.

**Copy:**
- `account_exists_requires_linking` (login): "An account with this email already exists. Sign in with
  your password, then connect Google in Account settings."
- `sso_cancelled`: "Connecting Google was cancelled."
- `sso_failed`: "Connecting Google didn't work. Please try again."
- `email_not_verified`: "Your account's email and your Google email must both be verified."
- `google_email_mismatch`: "Choose the Google account that uses the same email as this account."
- `google_in_use`: "That Google account is already connected to another account."
- Section: heading "Google sign-in"; "Connected. You can sign in with Google."; "Not connected. Confirm
  your password to connect it."; for an unverified email, "Verify your email before connecting Google."
  with no form.

- [ ] **Step 1: Write the tests.** Unit: `linkErrorMessage` has text for the five codes and returns
  `null` for unknown, missing and array values. Browser: a verified user sees "Not connected", a wrong
  password shows "Current password is incorrect", and `/account?error=google_email_mismatch` shows its
  message while an unknown code shows none; an unverified user sees no "Connect Google" button.
- [ ] **Step 2: Run them.** `node --test src/lib/sso-errors.test.mjs` in `apps/web`;
  `npx playwright test account-emails` in `e2e`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement**, following `ChangePasswordForm.tsx`; on success set `window.location.href`
  to the returned `url`. Label the field "Your password": a second "Current password" would break the
  existing browser test and confuse screen-reader users.
- [ ] **Step 4: Run** both again, `auth.spec.ts`, then web lint and build. Expected: PASS.
- [ ] **Step 5: Update the docs.** `CLAUDE.md`: linking happens only from `/account`, with the
  password, a verified email and a matching Google address; never during sign-in. `ROADMAP.md`: mark
  the item `[~]` until the manual check passes, then `[x]`.
- [ ] **Step 6: Owner's manual check** with a real Google account: connect it on `/account`, sign out,
  then sign in with Google and land in the same account.
- [ ] **Step 7: Review.** `ponytail:ponytail-review` and the `security-reviewer` agent on the diff, then
  propose the commit.
