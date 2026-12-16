
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { buildApp } from "../src/app";
import { FastifyInstance } from "fastify";
import { createTestUser, createTestOrg } from "./test-utils";

vi.mock("../src/storage/service", () => ({
    createUploadUrl: vi.fn().mockResolvedValue("http://localhost:9000/saas-files/test-upload"),
    getStoredObjectMetadata: vi.fn(),
    createDownloadUrl: vi.fn().mockResolvedValue("http://localhost:9000/saas-files/test-download"),
    deleteStoredObject: vi.fn().mockResolvedValue(undefined),
}));

describe("Folders API", () => {
    let app: FastifyInstance;
    let ownerCookies: string[];
    let orgId: string;
    let projectId: string;

    beforeAll(async () => {
        app = buildApp();
        await app.ready();

        const owner = await createTestUser(app, "folder-owner");
        ownerCookies = owner.cookies;

        const org = await createTestOrg(app, ownerCookies, "Folder Org");
        orgId = org.organization.id;

        const project = await request(app.server)
            .post("/projects")
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Folder Test Project" });

        if (project.status !== 201) {
            throw new Error(`Failed to create test project: ${project.text}`);
        }

        projectId = project.body.project.id;
    });

    afterAll(async () => {
        await app.close();
    });

    it("should create a root folder", async () => {
        const response = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Documents" });

        expect(response.status).toBe(201);
        expect(response.body.folder.name).toBe("Documents");
        expect(response.body.folder.projectId).toBe(projectId);
        expect(response.body.folder.organizationId).toBe(orgId);
        expect(response.body.folder.parentId).toBeNull();
    });

    it("should create a nested folder", async () => {
        const parent = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Parent Folder" });

        expect(parent.status).toBe(201);

        const response = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                name: "Child Folder",
                parentId: parent.body.folder.id,
            });

        expect(response.status).toBe(201);
        expect(response.body.folder.name).toBe("Child Folder");
        expect(response.body.folder.parentId).toBe(parent.body.folder.id);
    });

    it("should reject an empty folder name", async () => {
        const response = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "   " });

        expect(response.status).toBe(400);
    });

    it("should reject an invalid project ID", async () => {
        const response = await request(app.server)
            .post("/projects/invalid-id/folders")
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Documents" });

        expect(response.status).toBe(400);
    });

    it("should list root folders", async () => {
        const response = await request(app.server)
            .get(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(Array.isArray(response.body.folders)).toBe(true);
        expect(
            response.body.folders.every(
                (folder: { parentId: string | null }) => folder.parentId === null
            )
        ).toBe(true);
    });

    it("should list children of a parent folder", async () => {
        const parent = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Parent For Listing" });

        expect(parent.status).toBe(201);

        const child = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                name: "Nested For Listing",
                parentId: parent.body.folder.id,
            });

        expect(child.status).toBe(201);

        const response = await request(app.server)
            .get(`/projects/${projectId}/folders`)
            .query({ parentId: parent.body.folder.id })
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(response.body.folders).toHaveLength(1);
        expect(response.body.folders[0].id).toBe(child.body.folder.id);
    });

    it("should get a single folder with its parent and children", async () => {
        const parent = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Parent For Details" });

        expect(parent.status).toBe(201);

        const child = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                name: "Child For Details",
                parentId: parent.body.folder.id,
            });

        expect(child.status).toBe(201);

        const response = await request(app.server)
            .get(`/projects/${projectId}/folders/${parent.body.folder.id}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(response.body.folder.id).toBe(parent.body.folder.id);
        expect(response.body.folder.children).toHaveLength(1);
        expect(response.body.folder.children[0].id).toBe(child.body.folder.id);
    });

    it("should rename a folder", async () => {
        const created = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Old Folder Name" });

        expect(created.status).toBe(201);

        const response = await request(app.server)
            .put(`/projects/${projectId}/folders/${created.body.folder.id}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "New Folder Name" });

        expect(response.status).toBe(200);
        expect(response.body.folder.name).toBe("New Folder Name");
    });

    it("should move a folder to the root", async () => {
        const parent = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Move Parent" });

        expect(parent.status).toBe(201);

        const child = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                name: "Move Child",
                parentId: parent.body.folder.id,
            });

        expect(child.status).toBe(201);

        const response = await request(app.server)
            .put(`/projects/${projectId}/folders/${child.body.folder.id}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ parentId: null });

        expect(response.status).toBe(200);
        expect(response.body.folder.parentId).toBeNull();
    });

    it("should reject an update with no fields", async () => {
        const created = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Update Validation" });

        expect(created.status).toBe(201);

        const response = await request(app.server)
            .put(`/projects/${projectId}/folders/${created.body.folder.id}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({});

        expect(response.status).toBe(400);
    });

    it("should reject a folder from another project", async () => {
        const otherProject = await request(app.server)
            .post("/projects")
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Another Project" });

        expect(otherProject.status).toBe(201);

        const folder = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Private Folder" });

        expect(folder.status).toBe(201);

        const response = await request(app.server)
            .get(
                `/projects/${otherProject.body.project.id}/folders/${folder.body.folder.id}`
            )
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(404);
    });

    it("should delete a folder", async () => {
        const created = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Folder To Delete" });

        expect(created.status).toBe(201);

        const folderId = created.body.folder.id;

        const response = await request(app.server)
            .delete(`/projects/${projectId}/folders/${folderId}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);
        expect(response.body.message).toBe("Folder deleted");

        const getResponse = await request(app.server)
            .get(`/projects/${projectId}/folders/${folderId}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(getResponse.status).toBe(404);
    });

    it("should delete descendant folders when deleting a parent", async () => {
        const parent = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({ name: "Cascade Parent" });

        expect(parent.status).toBe(201);

        const child = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                name: "Cascade Child",
                parentId: parent.body.folder.id,
            });

        expect(child.status).toBe(201);

        const grandchild = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId)
            .send({
                name: "Cascade Grandchild",
                parentId: child.body.folder.id,
            });

        expect(grandchild.status).toBe(201);

        const response = await request(app.server)
            .delete(`/projects/${projectId}/folders/${parent.body.folder.id}`)
            .set("Cookie", ownerCookies)
            .set("x-organization-id", orgId);

        expect(response.status).toBe(200);

        for (const folderId of [
            parent.body.folder.id,
            child.body.folder.id,
            grandchild.body.folder.id,
        ]) {
            const getResponse = await request(app.server)
                .get(`/projects/${projectId}/folders/${folderId}`)
                .set("Cookie", ownerCookies)
                .set("x-organization-id", orgId);

            expect(getResponse.status).toBe(404);
        }
    });

    it("should reject unauthenticated requests", async () => {
        const response = await request(app.server)
            .get(`/projects/${projectId}/folders`);

        expect(response.status).toBe(401);
    });
});

describe("Folder listing and contents summary", () => {
    let app: FastifyInstance;
    let cookies: string[];
    let orgId: string;
    let projectId: string;

    async function folder(name: string, parentId?: string) {
        const res = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId)
            .send({ name, parentId });
        return res.body.folder.id as string;
    }

    async function pendingFile(folderId: string, name: string) {
        const res = await request(app.server)
            .post(`/projects/${projectId}/files/upload-url`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId)
            .send({ name, originalName: name, mimeType: "text/plain", size: 10, folderId });
        expect(res.status).toBe(201);
    }

    beforeAll(async () => {
        app = buildApp();
        await app.ready();
        const owner = await createTestUser(app, "folder-list-owner");
        cookies = owner.cookies;
        const org = await createTestOrg(app, cookies, "Folder List Org");
        orgId = org.organization.id;
        const project = await request(app.server)
            .post("/projects")
            .set("Cookie", cookies)
            .set("x-organization-id", orgId)
            .send({ name: "Folder List Project" });
        projectId = project.body.project.id;
    });

    afterAll(async () => {
        await app.close();
    });

    it("lists every folder with all=true", async () => {
        const a = await folder("A");
        const b = await folder("B", a);
        const c = await folder("C", b);

        const res = await request(app.server)
            .get(`/projects/${projectId}/folders?all=true`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(200);
        const byId = new Map(res.body.folders.map((f: { id: string; parentId: string | null }) => [f.id, f.parentId]));
        expect(byId.get(a)).toBeNull();
        expect(byId.get(b)).toBe(a);
        expect(byId.get(c)).toBe(b);
    });

    it("rejects all=true combined with parentId", async () => {
        const a = await folder("Combo");
        const res = await request(app.server)
            .get(`/projects/${projectId}/folders?all=true&parentId=${a}`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(400);
    });

    it("summarizes a folder's contents", async () => {
        const a = await folder("Sum A");
        const b = await folder("Sum B", a);
        const c = await folder("Sum C", b);
        await pendingFile(a, "one.txt");
        await pendingFile(a, "two.txt");
        await pendingFile(c, "three.txt");

        const res = await request(app.server)
            .get(`/projects/${projectId}/folders/${a}/contents-summary`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ folderCount: 2, fileCount: 3 });
    });

    it("all=true for another organization's project is 404", async () => {
        const other = await createTestUser(app, "folder-all-other");
        const otherOrg = await createTestOrg(app, other.cookies, "Other All Org");
        const otherProject = await request(app.server)
            .post("/projects")
            .set("Cookie", other.cookies)
            .set("x-organization-id", otherOrg.organization.id)
            .send({ name: "Other All Project" });
        await request(app.server)
            .post(`/projects/${otherProject.body.project.id}/folders`)
            .set("Cookie", other.cookies)
            .set("x-organization-id", otherOrg.organization.id)
            .send({ name: "Hidden" });

        const res = await request(app.server)
            .get(`/projects/${otherProject.body.project.id}/folders?all=true`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(404);
        expect(res.body.folders).toBeUndefined();
    });

    it("summary of another organization's folder is 404", async () => {
        const other = await createTestUser(app, "folder-list-other");
        const otherOrg = await createTestOrg(app, other.cookies, "Other Folder Org");
        const otherOrgId = otherOrg.organization.id;
        const otherProject = await request(app.server)
            .post("/projects")
            .set("Cookie", other.cookies)
            .set("x-organization-id", otherOrgId)
            .send({ name: "Other Project" });
        const otherFolder = await request(app.server)
            .post(`/projects/${otherProject.body.project.id}/folders`)
            .set("Cookie", other.cookies)
            .set("x-organization-id", otherOrgId)
            .send({ name: "Secret" });

        const res = await request(app.server)
            .get(`/projects/${projectId}/folders/${otherFolder.body.folder.id}/contents-summary`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId);

        expect(res.status).toBe(404);
    });
});

describe("Folder move rules", () => {
    let app: FastifyInstance;
    let cookies: string[];
    let orgId: string;
    let projectId: string;

    async function folder(name: string, parentId?: string) {
        const res = await request(app.server)
            .post(`/projects/${projectId}/folders`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId)
            .send({ name, parentId });
        return res.body.folder.id as string;
    }

    function move(id: string, parentId: string | null) {
        return request(app.server)
            .put(`/projects/${projectId}/folders/${id}`)
            .set("Cookie", cookies)
            .set("x-organization-id", orgId)
            .send({ parentId });
    }

    beforeAll(async () => {
        app = buildApp();
        await app.ready();
        const owner = await createTestUser(app, "folder-move-owner");
        cookies = owner.cookies;
        const org = await createTestOrg(app, cookies, "Folder Move Org");
        orgId = org.organization.id;
        const project = await request(app.server)
            .post("/projects")
            .set("Cookie", cookies)
            .set("x-organization-id", orgId)
            .send({ name: "Folder Move Project" });
        projectId = project.body.project.id;
    });

    afterAll(async () => {
        await app.close();
    });

    it("rejects moving a folder into its own child", async () => {
        const a = await folder("Move A");
        const b = await folder("Move B", a);

        const res = await move(a, b);

        expect(res.status).toBe(409);
        expect(res.body.error).toBe("A folder can't be moved into itself or one of its subfolders.");
    });

    it("rejects moving a folder into itself", async () => {
        const a = await folder("Self");

        const res = await move(a, a);

        expect(res.status).toBe(409);
        expect(res.body.error).toBe("A folder can't be moved into itself or one of its subfolders.");
    });

    it("moves a folder under another folder", async () => {
        const a = await folder("Target");
        const b = await folder("Mover");

        const res = await move(b, a);

        expect(res.status).toBe(200);
        expect(res.body.folder.parentId).toBe(a);
    });
});
