# Google sign-in nonce check: design

Approved by the owner in conversation on 2026-12-26. Phase 2 item in `ROADMAP.md`.

## Why

Google's ID token says who the user is, but nothing ties it to the sign-in that asked for it. A nonce
does: we send a random value, Google copies it into the signed token, and we compare. `state` and PKCE
already cover related attacks, so this is an extra layer.

## Goals

- Every sign-in sends a new random nonce, kept with `state` in the HttpOnly `sso_state` cookie.
- After the token's signature is verified, its nonce must equal the cookie's. A missing nonce on
  either side, or on both, is refused.
- A refusal creates no user and no session, and goes to `/login?error=sso_failed`.

## Non-goals

- New error text, settings, tables or screens; other providers; account linking.

## Approaches

1. **Keep the nonce in the existing cookie (chosen).** Same lifetime and protection as `state`.
2. **Store it in the database.** A new table and cleanup for little gain.
3. **Another OIDC library.** `google-auth-library` verifies the token and exposes `nonce`; only the
   comparison is missing.

## Effect

A Google sign-in in progress during the release has to be started again.
