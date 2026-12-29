// Run: node --test src/lib/sso-errors.test.mjs (Node 22.18+/24 strips the TS types).
import { test } from "node:test";
import assert from "node:assert/strict";
import { linkErrorMessage, loginErrorMessage } from "./sso-errors.ts";

test("known codes get a message", () => {
  for (const code of ["account_exists_requires_linking", "email_not_verified", "sso_cancelled", "sso_failed"]) {
    assert.equal(typeof loginErrorMessage(code), "string", code);
  }
});

test("unknown or missing codes show nothing (no attacker-chosen text)", () => {
  assert.equal(loginErrorMessage("<script>alert(1)</script>"), null);
  assert.equal(loginErrorMessage(undefined), null);
  assert.equal(loginErrorMessage(["sso_failed"]), null);
});

test("connecting Google: known codes get a message, anything else gets none", () => {
  for (const code of ["sso_cancelled", "sso_failed", "email_not_verified", "google_email_mismatch", "google_in_use"]) {
    assert.equal(typeof linkErrorMessage(code), "string", code);
  }
  for (const code of ["<script>alert(1)</script>", "toString", undefined, ["sso_failed"]]) {
    assert.equal(linkErrorMessage(code), null);
  }
});
