import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { prisma } from "../src/db";
import { adminDb } from "./admin-db";
import { uploadWindowClosesAt } from "../src/storage/lifecycle";
import { createTestUser, createTestOrg } from "./test-utils";

vi.mock("../src/storage/service", () => ({
    createUploadUrl: vi.fn().mockResolvedValue("http://localhost:9000/saas-files/test-upload"),
    getStoredObjectMetadata: vi.fn().mockResolvedValue({ size: 10, contentType: "text/plain" }),
    createDownloadUrl: vi.fn().mockResolvedValue("http://localhost:9000/saas-files/test-download"),
    deleteStoredObject: vi.fn().mockResolvedValue(undefined),
}));

type Tenant = { cookies: string[]; orgId: string; projectId: string };

describe("Recursive folder delete", () => {
    let app: FastifyInstance;
    let t: Tenant;

    async function tenant(prefix: string): Promise<Tenant> {
        const user = await createTestUser(app, prefix);
        const org = await createTestOrg(app, user.cookies, `${prefix} Org`);
        const orgId = org.organization.id;
        const project = await request(app.server)
            .post("/projects")
            .set("Cookie", user.cookies)
            .set("x-organization-id", orgId)
            .send({ name: `${prefix} Project` });
        return { cookies: user.cookies, orgId, projectId: project.body.project.id };
    }

    async function folder(at: Tenant, name: string, parentId?: string) {
        const res = await request(app.server)
            .post(`/projects/${at.projectId}/folders`)
            .set("Cookie", at.cookies)
            .set("x-organization-id", at.orgId)
            .send({ name, parentId });
        return res.body.folder.id as string;
    }

    async function file(at: Tenant, name: string, folderId: string | null, complete = false) {
        const res = await request(app.server)
            .post(`/projects/${at.projectId}/files/upload-url`)
            .set("Cookie", at.cookies)
            .set("x-organization-id", at.orgId)
            .send({ name, originalName: name, mimeType: "text/plain", size: 10, folderId });
        expect(res.status).toBe(201);
        const id = res.body.file.id as string;
        if (complete) {
            const done = await request(app.server)
                .post(`/projects/${at.projectId}/files/complete`)
                .set("Cookie", at.cookies)
                .set("x-organization-id", at.orgId)
                .send({ fileId: id });
            expect(done.status).toBe(200);
        }
        return prisma.file.findUniqueOrThrow({ where: { id } });
    }

    function deleteFolder(at: Tenant, folderId: string) {
        return request(app.server)
            .delete(`/projects/${at.projectId}/folders/${folderId}`)
            .set("Cookie", at.cookies)
            .set("x-organization-id", at.orgId);
    }

    beforeAll(async () => {
        app = buildApp();
        await app.ready();
        t = await tenant("folder-del");
    });

    afterAll(async () => {
        await app.close();
    });

    it("deletes subfolders and their files", async () => {
        const a = await folder(t, "A");
        const b = await folder(t, "B", a);
        const f1 = await file(t, "f1.txt", a, true);
        const f2 = await file(t, "f2.txt", b);
        const f3 = await file(t, "f3.txt", null);

        const res = await deleteFolder(t, a);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ folderCount: 1, fileCount: 2 });
        expect(await adminDb.folder.findMany({ where: { id: { in: [a, b] } } })).toEqual([]);
        expect(await prisma.file.findMany({ where: { id: { in: [f1.id, f2.id] } } })).toEqual([]);
        expect(await prisma.file.findUnique({ where: { id: f3.id } })).not.toBeNull();
    });

    it("queues one cleanup job per deleted file", async () => {
        const a = await folder(t, "Jobs A");
        const b = await folder(t, "Jobs B", a);
        const f1 = await file(t, "j1.txt", a, true);
        const f2 = await file(t, "j2.txt", b);

        await deleteFolder(t, a);

        const jobs = await prisma.storageCleanupJob.findMany({
            where: { storageKey: { in: [f1.storageKey, f2.storageKey] } },
        });
        expect(jobs).toHaveLength(2);
        for (const f of [f1, f2]) {
            const job = jobs.find((j) => j.storageKey === f.storageKey)!;
            expect(job.nextAttemptAt.getTime()).toBe(uploadWindowClosesAt(f.createdAt).getTime());
            expect(job.organizationId).toBe(t.orgId);
            expect(job.projectId).toBe(t.projectId);
        }
    });

    it("writes one FOLDER_DELETED audit entry with counts", async () => {
        const a = await folder(t, "Audit A");
        await folder(t, "Audit B", a);
        await file(t, "a1.txt", a);
        await file(t, "a2.txt", a);

        await deleteFolder(t, a);

        const entries = await prisma.auditLog.findMany({
            where: { action: "FOLDER_DELETED", resourceId: a },
        });
        expect(entries).toHaveLength(1);
        expect(entries[0].metadata).toMatchObject({ folderCount: 1, fileCount: 2 });
    });

    it("cannot delete another organization's folder", async () => {
        const other = await tenant("folder-del-other");
        const theirs = await folder(other, "Theirs");
        const theirFile = await file(other, "secret.txt", theirs);

        const res = await deleteFolder(t, theirs);

        expect(res.status).toBe(404);
        expect(await adminDb.folder.findUnique({ where: { id: theirs } })).not.toBeNull();
        expect(await prisma.file.findUnique({ where: { id: theirFile.id } })).not.toBeNull();
        expect(await prisma.storageCleanupJob.count({ where: { storageKey: theirFile.storageKey } })).toBe(0);
    });
});
