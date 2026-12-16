
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { buildApp } from "../src/app";
import { FastifyInstance } from "fastify";
import { createTestUser, createTestOrg } from "./test-utils";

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
