# Account email cooldown: design

Approved by the owner in conversation on 2026-12-26. Phase 2 item in `ROADMAP.md`.

## Why

Verification and reset emails are limited per client IP. Someone with many IPs can flood one inbox, and
each new email cancels the link the person already has.

## Goals

- One email per account and kind (verification, reset) every 5 minutes, whatever the client IP.
- During the wait nothing is sent and the earlier link keeps working.
- Two simultaneous requests send one email, also across API instances.
- A failed send does not start the wait.
- `POST /auth/forgot-password` still answers the same whether or not the account exists.

## Non-goals

- Invitation emails (own limits and roadmap item), a daily cap, a new setting or migration.

## Approaches

1. **Conditional write on the saved link (chosen).** `EmailToken.createdAt` becomes the time of the
   last send. The database decides who may send.
2. **In-memory limit.** Lost on restart and counted per API instance.
3. **Daily cap.** Needs a counter, and an attacker could use it up to block a real reset.

## What users see

- Resend during the wait: 429, "We already sent you an email. Check your inbox, or try again in a few
  minutes."
- Reset request during the wait: the usual answer. The page tells everyone "You can request a new link
  every 5 minutes."
