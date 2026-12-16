// Run: node --test src/lib/api-client.test.mjs (Node 22.18+/24 strips the TS types).
import { test } from "node:test";
import assert from "node:assert/strict";
import { apiClient } from "./api-client.ts";

function captureFetch() {
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    return calls;
}

test("sends no JSON content type on a request without a body", async () => {
    const calls = captureFetch();
    await apiClient("/projects/p/files/f", { method: "DELETE", headers: { "x-organization-id": "o" } });
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get("content-type"), null);
    assert.equal(headers.get("x-organization-id"), "o");
});

test("sends a JSON content type when there is a body", async () => {
    const calls = captureFetch();
    await apiClient("/projects", { method: "POST", body: JSON.stringify({ name: "x" }) });
    assert.equal(new Headers(calls[0].init.headers).get("content-type"), "application/json");
});

test("returns an error instead of throwing when the network fails", async () => {
    globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
    };
    const result = await apiClient("/projects/p/folders", { method: "POST", body: "{}" });
    assert.equal(result.error, "Network error. Check your connection and try again.");
});
