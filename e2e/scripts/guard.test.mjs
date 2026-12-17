import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTestTarget } from "./guard.mjs";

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

test("accepts the marked e2e database and bucket", () => {
  assert.equal(checkTestTarget(safe), null);
});
