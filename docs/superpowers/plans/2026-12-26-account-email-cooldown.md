# Account Email Cooldown Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** At most one verification email and one reset email per account every 5 minutes.

**Architecture:** `sendAccountEmail` claims the `EmailToken` row with a conditional write before it
sends, and gives the claim back if sending fails.

**Tech Stack:** Fastify 5, Prisma 7.9.1, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-26-account-email-cooldown-design.md`

## Global Constraints

- Tests use the marked test databases only. No migration, no new setting.
- Never log the link or the address.
- No commit or push without the owner's approval.

## Review Focus

- The sign-up email counts: a resend straight after sign-up waits.
- A reset request is not blocked by a recent verification email.

---

### Task 1: The cooldown

**Files:**
- Modify: `apps/api/src/auth/email-tokens.ts`, `apps/api/src/auth/routes.ts` (resend route)
- Modify: `apps/web/src/app/forgot-password/ForgotPasswordForm.tsx`
- Test: `apps/api/tests/account-emails.test.ts`, `e2e/tests/account-emails.spec.ts`
- Docs: `CLAUDE.md` section 4, `ROADMAP.md`

**Interfaces:**
- `sendAccountEmail(app, user, purpose): Promise<"sent" | "failed" | "waiting">`

- [ ] **Step 1: Write the API tests:** a resend during the wait gives 429 and sends nothing, and the
  first link works; the same for a reset, with an unchanged answer; two simultaneous resends after the
  wait send one email; a failed send can be retried at once. The existing "resend replaces the link"
  test ends the wait by backdating `createdAt`.
- [ ] **Step 2: Run them.** `npx vitest run tests/account-emails.test.ts`. Expected: the wait tests FAIL.
- [ ] **Step 3: Implement.** `updateMany` where `createdAt` is over 5 minutes old, else `createMany` with
  `skipDuplicates`; neither wrote a row means `waiting`. On failure set `createdAt` to the epoch.
- [ ] **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Add the page text and a browser check** that "Resend email" shows the wait message.
- [ ] **Step 6: Run the API suite, build, web lint and build, and the browser tests.** Expected: PASS.
- [ ] **Step 7: Update the docs and ask the owner** to approve the commit and push.
