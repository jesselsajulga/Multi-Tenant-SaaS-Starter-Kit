# Remove Identity Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The workspace login can no longer read any user email or workspace name.

**Architecture:** The invitation list stops joining `User` and looks up its senders' emails through
the system client. A migration then revokes the grants nothing uses any more.

**Tech Stack:** Fastify 5, Prisma 7.9.1, PostgreSQL 15, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-25-remove-identity-reads-design.md`

## Global Constraints

- Tests and migrations run only against the marked disposable test databases. The dev database
  needs the owner's separate approval.
- No edits to environment settings files, and no settings or example values in docs, commits or PR text.
- Never widen a grant to make a test pass.
- No commit or push without the owner's approval; no attribution trailers.

## Review Focus

- The sender has left the workspace: their email still shows (Task 1).
- A workspace with no invitations: an empty list, not an error (Task 1).
- Several invitations from one sender: each shows the email (Task 1).
- A member of another workspace asks for the list: refused, no emails returned (Task 1).
- Writes that reference `User` or `Organization` still pass their foreign key checks (Task 2, full suite).

---

### Task 1: Invitation list without the join

**Files:**
- Modify: `apps/api/src/invitations/routes.ts:177-196` (`GET /organizations/:organizationId/invitations`)
- Test: `apps/api/tests/invitations.test.ts`

**Interfaces:**
- Produces: the unchanged response `{ invitations: [{ id, email, role, status, expiresAt, createdAt, inviter: { email } }] }`.

- [ ] **Step 1: Write the tests** in a new `describe('GET /organizations/:organizationId/invitations')`,
  each with its own workspace:
  - `shows the sender of every invitation, also after they left the workspace`: the owner sends two
    invitations, a second member is added, and the owner's membership row is deleted with `adminDb`.
    The second member's request returns 200, and for each of the two:

    ```ts
    expect(invitation.inviter).toEqual({ email: owner.email });
    expect(invitation).not.toHaveProperty('inviterId');
    ```
  - `returns an empty list for a workspace without invitations`: 200, `{ invitations: [] }`.
  - `refuses a user from another workspace`: the same status the members list gives them, and
    `expect(res.text).not.toContain(owner.email)`.

- [ ] **Step 2: Run them.** `npx vitest run tests/invitations.test.ts`
  Expected: PASS. They pin today's behavior; Task 2 supplies the failing test for the change.

- [ ] **Step 3: Change the route.** Select `inviterId` instead of `inviter`. Load the emails with
  `prisma.user.findMany` for the distinct `inviterId`s, selecting `id` and `email`. Build each
  response item without `inviterId` and with `inviter: { email }`. The foreign key is `Restrict`, so
  every sender exists.

- [ ] **Step 4: Run them again.** Same command. Expected: PASS.

### Task 2: Revoke the grants

**Files:**
- Create: `apps/api/prisma/migrations/20261225120000_remove_identity_reads/migration.sql`
- Modify: `apps/api/tests/db-privileges.test.ts`, `CLAUDE.md` section 5, `ROADMAP.md`

**Interfaces:**
- Consumes: Task 1's route, which no longer joins `User` as `app_user`.

- [ ] **Step 1: Change the privilege tests.**
  - Move `Organization` and `User` under "No access", and make `app_system`'s `Subscription`
    `['SELECT', 'UPDATE']`.
  - Delete `EXPECTED_COLUMN_SELECT` and its test. Add `app_user` to the roles in the "no column-only
    grants" test and rename it `gives no role column-only grants, which the table check cannot see`.
  - Replace the password hash test by adding `User` and `Organization` to the `cannot read %s` list,
    and add `SELECT "id", "email" FROM "User"` and `SELECT "id", "name" FROM "Organization"`, each
    rejected with code `42501`.
  - Replace the "join that selects the granted columns works" test with one that expects the same
    query to reject with `/permission denied/i`. Keep the `include: { inviter: true }` test.

- [ ] **Step 2: Run them.** `npx vitest run tests/db-privileges.test.ts`
  Expected: FAIL. The database still grants both column reads and the `Subscription` insert.

- [ ] **Step 3: Write the migration.**

  ```sql
  REVOKE SELECT ("id", "name") ON "Organization" FROM app_user;
  REVOKE SELECT ("id", "email") ON "User" FROM app_user;
  REVOKE INSERT ON "Subscription" FROM app_system;
  ```

  Head it with a comment: deploy the code first, because the previous version joins `User` here.

- [ ] **Step 4: Apply it** to each marked test database with `npx prisma migrate deploy`, after
  confirming the target's name and marker.

- [ ] **Step 5: Run the privilege and invitation tests.**
  `npx vitest run tests/db-privileges.test.ts tests/invitations.test.ts`. Expected: PASS.

- [ ] **Step 6: Prove Task 1 was needed.** Temporarily restore the old `inviter` join and run the
  invitation tests. Expected: FAIL with a 500 on the list. Put Task 1's version back; expected: PASS.

- [ ] **Step 7: Run everything.** API suite, storage integration suites, `npm run build` in
  `apps/api`, and the browser tests. Expected: all pass; the Team page still shows the sender.

- [ ] **Step 8: Update the docs.** `CLAUDE.md` section 5: `app_user` has no access to `User` or
  `Organization`; read names and emails through `prisma` after authorization. `ROADMAP.md`: tick
  both Phase 3 items, note that access was removed instead of adding row policies, and update
  "Last updated" and "You are here".

- [ ] **Step 9: Ask the owner** to approve one commit for both tasks, the push, and applying the
  migration to the dev database.
