import { describe, expect, it, vi } from "vitest";
import {
    lockForFileCreation,
    lockForOrganizationDeletion,
    lockForProjectDeletion,
    uploadWindowClosesAt,
    UPLOAD_URL_EXPIRY_SECONDS,
} from "../src/storage/lifecycle";

// Records each advisory lock call as "<mode> <key>".
function recordingTx() {
    const calls: string[] = [];
    const tx = {
        $executeRaw: vi.fn(async (strings: TemplateStringsArray, key: string) => {
            calls.push(`${strings.join("?").includes("_shared(") ? "shared" : "exclusive"} ${key}`);
            return 1;
        }),
    };
    return { tx: tx as never, calls };
}

describe("uploadWindowClosesAt", () => {
    it("is the URL expiry plus a 15 minute grace after the file row was created", () => {
        const createdAt = new Date("2026-12-15T12:00:00.000Z");
        expect(UPLOAD_URL_EXPIRY_SECONDS).toBe(300);
        expect(uploadWindowClosesAt(createdAt).toISOString()).toBe("2026-12-15T12:20:00.000Z");
    });
});

describe("storage lifecycle locks", () => {
    it("file creation shares the organization and project locks, organization first", async () => {
        const { tx, calls } = recordingTx();
        await lockForFileCreation(tx, "org-1", "project-1");
        expect(calls).toEqual([
            "shared storage-lifecycle:org:org-1",
            "shared storage-lifecycle:project:project-1",
        ]);
    });

    it("project deletion shares the organization lock and owns the project lock", async () => {
        const { tx, calls } = recordingTx();
        await lockForProjectDeletion(tx, "org-1", "project-1");
        expect(calls).toEqual([
            "shared storage-lifecycle:org:org-1",
            "exclusive storage-lifecycle:project:project-1",
        ]);
    });

    it("organization deletion owns the organization lock", async () => {
        const { tx, calls } = recordingTx();
        await lockForOrganizationDeletion(tx, "org-1");
        expect(calls).toEqual(["exclusive storage-lifecycle:org:org-1"]);
    });
});
