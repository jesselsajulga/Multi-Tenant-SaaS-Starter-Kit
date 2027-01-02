import { test } from "node:test";
import assert from "node:assert/strict";
import { embedWords } from "./voyage-stub.mjs";

const similarity = (a, b) => embedWords(a).reduce((sum, value, i) => sum + value * embedWords(b)[i], 0);

test("texts that share words are more similar", () => {
  assert.ok(similarity("how long do refunds take", "Refunds take 14 days") > 0.3);
  assert.ok(similarity("how long do refunds take", "Office hours") < 0.1);
});

test("text without words still has a direction", () => {
  assert.ok(Math.abs(similarity("!!!", "!!!") - 1) < 1e-9);
});
