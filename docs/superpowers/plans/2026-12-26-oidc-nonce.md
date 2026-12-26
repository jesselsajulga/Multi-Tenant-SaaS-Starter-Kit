# Google Sign-in Nonce Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse a Google ID token that was not issued for the sign-in in progress.

**Architecture:** The start route creates the nonce and stores it in `sso_state`; the provider sends it
and compares it after verifying the token.

**Tech Stack:** Fastify 5, google-auth-library, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-26-oidc-nonce-design.md`

## Global Constraints

- Tests use a marked test database and never contact Google.
- Never log the nonce, code, state or token.
- No commit or push without the owner's approval.

## Review Focus

- A cookie from before the release has no nonce, and neither does the token: refused.
- A refusal leaves no user and no session cookie.

---

### Task 1: Send and check the nonce

**Files:**
- Modify: `apps/api/src/auth/sso/routes.ts`, `apps/api/src/auth/sso/providers.ts`
- Test: `apps/api/tests/sso-nonce.test.ts`
- Docs: `CLAUDE.md` sections 4 and 12, `ROADMAP.md`

**Interfaces:**
- `getAuthorizationUrl(state: string, nonce: string, pkceChallenge?: string): Promise<string>`
- `exchangeCode(code: string, redirectUri: string, nonce: string, pkceVerifier?: string): Promise<IdentityProfile>`

- [ ] **Step 1: Write the tests**, faking only `OAuth2Client`'s `getToken` and `verifyIdToken`: the URL's
  nonce equals the cookie's and differs per sign-in; a matching nonce signs in; a wrong nonce, or one
  missing from the token, the cookie or both, gives `sso_failed`, no session cookie and no user.
- [ ] **Step 2: Run them.** `npx vitest run tests/sso-nonce.test.ts`. Expected: all fail except the
  matching one, which pins today's behavior.
- [ ] **Step 3: Implement** the two signatures and the comparison.
- [ ] **Step 4: Run them again, then the API suite and the build.** Expected: PASS.
- [ ] **Step 5: Update the docs.**
- [ ] **Step 6: Owner signs in with Google once**, then approves the commit and push.
