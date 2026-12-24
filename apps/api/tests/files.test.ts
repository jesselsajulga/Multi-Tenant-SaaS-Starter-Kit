import {
    describe,
    it,
    expect,
    beforeAll,
    afterAll,
    vi,
} from "vitest";

import request from "supertest";
import type { FastifyInstance } from "fastify";

import { buildApp } from "../src/app";
import { createTestUser, createTestOrg } from "./test-utils";
import type { CreateFileUploadInput } from "../src/files/schema";

vi.mock("../src/storage/service", () => ({
    createUploadUrl: vi.fn().mockResolvedValue(
        "http://localhost:9000/saas-files/test-upload"
    ),
    getStoredObjectMetadata: vi.fn(),
    createDownloadUrl: vi.fn().mockResolvedValue(
        "http://localhost:9000/saas-files/test-download"
    ),
    deleteStoredObject: vi.fn().mockResolvedValue(undefined),
}));

import { prisma } from "../src/db";
import { adminDb } from "./admin-db";
import {
    createUploadUrl,
    getStoredObjectMetadata,
    createDownloadUrl,
    deleteStoredObject,
} from "../src/storage/service";

describe("Files API", () => {
    let app: FastifyInstance;
    let ownerCookies: string[];
    let orgId: string;
    let projectId: string;

    const fileData = {
        name: "document.txt",
        originalName: "document.txt",
        mimeType: "text/plain",
        size: 1024,
    };

    beforeAll(async () => {
        app = buildApp();
        await app.ready();

        const owner = await createTestUser(app, "file-owner");
        ownerCookies = owner.cookies;

        const org = await createTestOrg(
            app,
            ownerCookies,
            "File Test Org"
        );

        orgId = org.organization.id;

        const project = await request(app.server)
            .post("/projects")
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "File Test Project" });

        if (project.status !== 201) {
            throw new Error(
                `Failed to create test project: ${project.text}`
            );
        }

        projectId = project.body.project.id;
    });

    afterAll(async () => {
        await app.close();
    });

    async function createPendingFile(
        data: CreateFileUploadInput = fileData
    ) {
        return request(app.server)
            .post(`/projects/${projectId}/files/upload-url`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send(data);
    }

    async function completeFile(fileId: string) {
        return request(app.server)
            .post(`/projects/${projectId}/files/complete`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ fileId });
    }

    it("should create a pending file and return an upload URL", async () => {
        const response = await createPendingFile();

        expect(response.status).toBe(201);
        expect(response.body.file.name).toBe("document.txt");
        expect(response.body.file.originalName).toBe("document.txt");
        expect(response.body.file.projectId).toBe(projectId);
        expect(response.body.file.organizationId).toBe(orgId);
        expect(response.body.file.status).toBe("PENDING");
        expect(response.body.file.size).toBe(1024);
        expect(response.body.uploadUrl).toContain("localhost:9000");
        expect(response.body.expiresIn).toBe(300);
    });

    it("should reject an empty file name", async () => {
        const response = await createPendingFile({
            ...fileData,
            name: "   ",
        });

        expect(response.status).toBe(400);
    });

    it("should reject a file larger than 100 MB", async () => {
        const response = await createPendingFile({
            ...fileData,
            size: 101 * 1024 * 1024,
        });

        expect(response.status).toBe(400);
    });

    it("should reject an invalid project ID", async () => {
        const response = await request(app.server)
            .post("/projects/invalid-id/files/upload-url")
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send(fileData);

        expect(response.status).toBe(400);
    });

    it("should reject an upload to a nonexistent project", async () => {
        const response = await request(app.server)
            .post(
                "/projects/00000000-0000-4000-8000-000000000000/files/upload-url"
            )
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send(fileData);

        expect(response.status).toBe(404);
    });

    it("should complete an upload after verifying the stored object", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        const fileId = created.body.file.id;

        vi.mocked(getStoredObjectMetadata).mockResolvedValue({
            size: 1024,
            contentType: "text/plain",
        });

        const response = await completeFile(fileId);

        expect(response.status).toBe(200);
        expect(response.body.file.id).toBe(fileId);
        expect(response.body.file.status).toBe("READY");
        expect(getStoredObjectMetadata).toHaveBeenCalled();
    });

    it("should reject completion when the object does not exist", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        vi.mocked(getStoredObjectMetadata).mockResolvedValue(null);

        const response = await completeFile(created.body.file.id);

        expect(response.status).toBe(400);
        expect(response.body.error).toContain("not found");
    });

    it("should reject completion when the uploaded size does not match", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        vi.mocked(getStoredObjectMetadata).mockResolvedValue({
            size: 2048,
            contentType: "text/plain",
        });

        const response = await completeFile(created.body.file.id);

        expect(response.status).toBe(400);
        expect(response.body.error).toContain("size");
    });

    it("should reject completion when the content type does not match", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        vi.mocked(getStoredObjectMetadata).mockResolvedValue({
            size: 1024,
            contentType: "application/pdf",
        });

        const response = await completeFile(created.body.file.id);

        expect(response.status).toBe(400);
        expect(response.body.error).toContain("content type");
    });

    it("should list only completed files", async () => {
        const pending = await createPendingFile();

        expect(pending.status).toBe(201);

        const ready = await createPendingFile({
            ...fileData,
            name: "ready-document.txt",
            originalName: "ready-document.txt",
        });

        expect(ready.status).toBe(201);

        vi.mocked(getStoredObjectMetadata).mockResolvedValue({
            size: 1024,
            contentType: "text/plain",
        });

        const completion = await completeFile(ready.body.file.id);

        expect(completion.status).toBe(200);

        const response = await request(app.server)
            .get(`/projects/${projectId}/files`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(Array.isArray(response.body.files)).toBe(true);

        expect(
            response.body.files.some(
                (file: { id: string }) => file.id === ready.body.file.id
            )
        ).toBe(true);

        expect(
            response.body.files.some(
                (file: { id: string }) => file.id === pending.body.file.id
            )
        ).toBe(false);
    });

    it("should generate a download URL for a ready file", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        vi.mocked(getStoredObjectMetadata).mockResolvedValue({
            size: 1024,
            contentType: "text/plain",
        });

        const completion = await completeFile(created.body.file.id);

        expect(completion.status).toBe(200);

        const response = await request(app.server)
            .get(
                `/projects/${projectId}/files/${created.body.file.id}/download-url`
            )
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(response.body.downloadUrl).toContain("localhost:9000");
        expect(response.body.expiresIn).toBe(300);

        expect(createDownloadUrl).toHaveBeenCalledWith(expect.any(String), "document.txt");
    });

    it("should reject downloading a pending file", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        const response = await request(app.server)
            .get(
                `/projects/${projectId}/files/${created.body.file.id}/download-url`
            )
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(404);
    });

    it("should delete a file and its stored object", async () => {
        const created = await createPendingFile();

        expect(created.status).toBe(201);

        const fileId = created.body.file.id;

        const response = await request(app.server)
            .delete(`/projects/${projectId}/files/${fileId}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(response.body.message).toBe("File deleted successfully");

        expect(deleteStoredObject).toHaveBeenCalled();

        const download = await request(app.server)
            .get(`/projects/${projectId}/files/${fileId}/download-url`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(download.status).toBe(404);
    });

    it("should upload a file into a project folder", async () => {
        const folder = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "File Test Folder" });

        expect(folder.status).toBe(201);

        const response = await createPendingFile({
            ...fileData,
            name: "folder-document.txt",
            originalName: "folder-document.txt",
            folderId: folder.body.folder.id,
        });

        expect(response.status).toBe(201);
        expect(response.body.file.folderId).toBe(folder.body.folder.id);
    });

    it("returns 404 when the folder is deleted while the URL is signed", async () => {
        const folder = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Vanishing Folder" });
        const folderId = folder.body.folder.id;

        vi.mocked(createUploadUrl).mockImplementationOnce(async () => {
            await adminDb.folder.delete({ where: { id: folderId } });
            return "http://localhost:9000/saas-files/test-upload";
        });

        const response = await createPendingFile({
            ...fileData,
            name: "late.txt",
            originalName: "late.txt",
            folderId,
        });

        expect(response.status).toBe(404);
        expect(response.body.error).toBe("Folder not found in this project");
        expect(await prisma.file.count({ where: { folderId } })).toBe(0);
    });

    it("should reject a folder belonging to another project", async () => {
        const otherProject = await request(app.server)
            .post("/projects")
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Another File Project" });

        expect(otherProject.status).toBe(201);

        const folder = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Private File Folder" });

        expect(folder.status).toBe(201);

        const response = await request(app.server)
            .post(`/projects/${otherProject.body.project.id}/files/upload-url`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                ...fileData,
                folderId: folder.body.folder.id,
            });

        expect(response.status).toBe(404);
    });

    it("should prevent access to a project through another organization", async () => {
        const otherOrg = await createTestOrg(
            app,
            ownerCookies,
            "Another File Organization"
        );

        const response = await request(app.server)
            .get(`/projects/${projectId}/files`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", otherOrg.organization.id);

        expect(response.status).toBe(404);
    });

    it("should reject unauthenticated requests", async () => {
        const response = await request(app.server)
            .get(`/projects/${projectId}/files`);

        expect(response.status).toBe(401);
    });
});
