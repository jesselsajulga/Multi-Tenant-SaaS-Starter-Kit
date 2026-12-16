// Run: node --test src/lib/safe-redirect.test.mjs (Node 22.18+/24 strips the TS types).
import { test } from "node:test";
import assert from "node:assert/strict";
import { safeReturnTo } from "./safe-redirect.ts";

test("keeps same-site paths, query and hash", () => {
    assert.equal(safeReturnTo("/invitations/accept?token=abc#x"), "/invitations/accept?token=abc#x");
    assert.equal(safeReturnTo("/organizations/123/team"), "/organizations/123/team");
});

test("rejects every way of naming another host", () => {
    for (const value of [
        "//evil.com",
        "//evil.com/organizations",
        "/\\evil.com",
        "/\t/evil.com",
        "/\n/evil.com",
        "https://evil.com",
        "javascript:alert(1)",
        "evil.com",
        "",
        null,
        undefined,
    ]) {
        assert.equal(safeReturnTo(value), "/organizations", JSON.stringify(value));
    }
});
