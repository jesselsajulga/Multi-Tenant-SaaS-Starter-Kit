import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { checkTestTarget, onDatabaseOf, verifyTestTarget } from "./guard.mjs";

const safe = {
  marker: "e2e-browser-test",
  database: "saas_e2e",
  devDatabase: "saas_dev",
  bucket: "saas-e2e",
  devBucket: "saas-dev",
};

test("refuses a database without the e2e marker", () => {
  assert.match(checkTestTarget({ ...safe, marker: null }), /e2e-browser-test/);
});

test("refuses the dev database even with the marker", () => {
  assert.match(checkTestTarget({ ...safe, database: "saas_dev" }), /dev database/);
});

test("refuses the dev bucket", () => {
  assert.match(checkTestTarget({ ...safe, bucket: "saas-dev" }), /dev bucket/);
});

test("refuses when one of the API's logins points at another database", async () => {
  const test = "postgresql://root:x@localhost:1/saas_e2e";
  for (const logins of [
    [test, "postgresql://app_system:x@localhost:1/saas_dev"],
    ["postgresql://app_tenant:x@other-host:1/saas_e2e", test],
    [undefined, test],
  ]) {
    assert.match(await verifyTestTarget(test, "saas-e2e", logins), /same database/);
  }
});

test("never repeats a malformed address, which may hold a password", async () => {
  const bad = "postgresql://app_tenant:hunter2/x@localhost:1/saas_e2e";
  const good = "postgresql://root:x@localhost:1/saas_e2e";
  assert.throws(() => onDatabaseOf(bad, good), (error) => !inspect(error).includes("hunter2"));
  assert.doesNotMatch(await verifyTestTarget(good, "saas-e2e", [bad]), /hunter2/);
});

test("moves a dev login onto the test database", () => {
  assert.equal(
    onDatabaseOf("postgresql://app_tenant:p%40ss@localhost:1/saas_dev", "postgresql://root:x@localhost:2/saas_e2e"),
    "postgresql://app_tenant:p%40ss@localhost:2/saas_e2e"
  );
});

test("accepts the marked e2e database and bucket", () => {
  assert.equal(checkTestTarget(safe), null);
});
