# Connect Google to a password account: design

Approved by the owner in conversation on 2026-12-29. Last open Phase 2 item in `ROADMAP.md`.

## Why

Google sign-in refuses an address that already has a password account
(`ACCOUNT_EXISTS_REQUIRES_LINKING`), and nothing lets the user connect the two.

## Goals

- `/account` has a "Google sign-in" section: "Connected", or a password field and "Connect Google".
- Connecting requires a session, a verified email and the correct current password.
- The Google address must be verified by Google and equal the account's address. Otherwise someone who
  got into an account could attach their own Google and keep access after a password reset.
- The callback requires the same user to still be signed in, and keeps the state, nonce and PKCE checks.
- A Google identity that belongs to another account is refused.
- Failures return to `/account` with a fixed code; only known codes show text.
- The login error tells the user to sign in with their password, then connect Google in account settings.

## Non-goals

- Disconnecting Google (needs a `DELETE` grant on `Identity`) or connecting a different address.
- Linking automatically during sign-in. Other providers. Migrations or dependencies.

## Approaches

1. **Connect from `/account` (chosen).** Small and reuses the Google flow; the user visits settings once.
2. **Ask for the password on the login page after the error.** Smoother, but must hold a pending Google
   identity between requests.
3. **Link automatically when the emails match.** Unsafe if someone else registered the address first.

## Known limit

The link request is kept in the unsigned `sso_state` cookie, like `state` and the nonce. Someone who
already controls the user's session could edit it and skip the password step. The matching-address and
verified-email rules are checked on the server in the callback, so all they could connect is the
owner's own Google address.

If that cookie is missing or expired, the callback cannot tell a link from a sign-in, so it goes to
`/login?error=sso_failed`, which sends a signed-in user on to their workspaces without a message.
