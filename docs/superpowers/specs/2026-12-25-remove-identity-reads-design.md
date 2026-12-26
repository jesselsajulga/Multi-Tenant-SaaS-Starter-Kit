# Workspace login loses access to User and Organization: design

Approved by the owner in conversation on 2026-12-25. Last Phase 3 items in `ROADMAP.md`.

## Why

`app_user`, the role behind the workspace login, may read `User(id, email)` and
`Organization(id, name)` with no row policy. SQL injected through that login could list every
user's email and every workspace's name.

## Goals

- `app_user` has no privilege on `User` or `Organization`, neither table nor column.
- `GET /organizations/:organizationId/invitations` returns the same response as before, including
  `inviter.email`, also when the sender has since left the workspace.
- `app_system` loses its unused `INSERT` on `Subscription`.

## Non-goals

- Limiting what `app_system` reads: sign-in and authorization need both tables.
- Stopping injected SQL from choosing another workspace through the database setting. Known limit,
  recorded in `CLAUDE.md` section 5.
- Any visible change to the web app, and any new setting.

## Approaches

1. **Remove the access (chosen).** One route needs it. That route reads the invitations through the
   workspace login, then only those senders' emails through the system login, as the members list
   already does. Least code; nothing left to list.
2. **Row policies on both tables.** Keeps the join, but `app_user` cannot read `OrganizationMember`,
   so the policies need a privileged function or a rule through invitations. More to maintain, and
   some names and emails stay readable.
3. **Store the sender's email on the invitation.** Needs a new column and a backfill, and duplicates
   personal data.

## Constraints

- The sender lookup runs only after `authorizeOrganizationAccess` succeeds, and only for the ids on
  invitations the workspace login returned.
- `inviterId` is not added to the response.
- Foreign key checks run as the tables' owner, so writes that reference either table keep working.
- **Release order:** deploy the code before the migration. The old code fails on the invitation list
  once the access is gone; the new code works before and after.
