// Run: node --test src/lib/files.test.mjs (Node 22.18+/24 strips the TS types).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    MAX_UPLOAD_BYTES,
    validateUploadFile,
    uploadMimeType,
    formatBytes,
    buildFolderOptions,
    sortEntries,
    relativeTime,
    indexStatus,
} from "./files.ts";

test("rejects empty, oversized and long-named files", () => {
    assert.equal(validateUploadFile({ name: "a.txt", size: 0 }), "a.txt is empty");
    assert.equal(
        validateUploadFile({ name: "big.zip", size: MAX_UPLOAD_BYTES + 1 }),
        "big.zip is larger than 100 MB"
    );
    assert.equal(validateUploadFile({ name: "ok.zip", size: MAX_UPLOAD_BYTES }), null);
    const long = "x".repeat(256);
    assert.equal(validateUploadFile({ name: long, size: 1 }), `${long} has a name longer than 255 characters`);
});

test("accepts a 255-character Unicode name", () => {
    assert.equal(validateUploadFile({ name: "é".repeat(255), size: 1 }), null);
    assert.notEqual(validateUploadFile({ name: "é".repeat(256), size: 1 }), null);
});

test("falls back to octet-stream for an empty type", () => {
    assert.equal(uploadMimeType(""), "application/octet-stream");
    assert.equal(uploadMimeType("image/png"), "image/png");
});

test("formats byte sizes", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1024), "1 KB");
    assert.equal(formatBytes(1.5 * 1024 * 1024), "1.5 MB");
});

test("builds an indented folder list and disables the moving subtree", () => {
    const folders = [
        { id: "d", name: "D", parentId: null },
        { id: "c", name: "C", parentId: "b" },
        { id: "a", name: "A", parentId: null },
        { id: "b", name: "B", parentId: "a" },
    ];
    const options = buildFolderOptions(folders, "b");
    assert.deepEqual(
        options.map((o) => [o.id, o.depth, o.disabled]),
        [
            ["a", 0, false],
            ["b", 1, true],
            ["c", 2, true],
            ["d", 0, false],
        ]
    );
    assert.equal(buildFolderOptions(folders).every((o) => !o.disabled), true);
});

test("sorts names naturally and case-insensitively", () => {
    const sorted = sortEntries([{ name: "file10" }, { name: "File2" }, { name: "apple" }]);
    assert.deepEqual(sorted.map((e) => e.name), ["apple", "File2", "file10"]);
});

test("describes times relative to now", () => {
    const now = new Date("2026-12-17T12:00:00Z");
    assert.equal(relativeTime(new Date("2026-12-17T11:59:30Z"), now), "just now");
    assert.equal(relativeTime(new Date("2026-12-17T11:55:00Z"), now), "5 minutes ago");
    assert.equal(relativeTime(new Date("2026-12-17T09:00:00Z"), now), "3 hours ago");
    assert.equal(relativeTime(new Date("2026-12-16T12:00:00Z"), now), "yesterday");
    assert.equal(relativeTime(new Date("2026-12-10T12:00:00Z"), now), "7 days ago");
});

test("describes whether a file can be searched", () => {
    assert.equal(indexStatus(null), null);
    assert.equal(indexStatus(undefined), null);
    assert.equal(indexStatus({ status: "READY", failureCode: null }).label, "Searchable");
    for (const status of ["PENDING", "PROCESSING"]) {
        assert.equal(indexStatus({ status, failureCode: null }).label, "Processing");
    }
    assert.deepEqual(indexStatus({ status: "FAILED", failureCode: "NO_TEXT" }), {
        label: "Not searchable",
        variant: "warning",
        reason: "No text was found. Scanned documents aren't supported.",
    });
    // A code added to the API later still gets an explanation.
    assert.equal(indexStatus({ status: "FAILED", failureCode: "NEW" }).reason, "Processing failed. Try again.");
});
