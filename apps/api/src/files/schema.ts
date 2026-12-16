import { z } from "zod";

export const projectIdParamsSchema = z
    .object({
        projectId: z.string().uuid(),
    })
    .strict();

export const createFileUploadSchema = z
    .object({
        name: z.string().trim().min(1).max(255),
        originalName: z.string().trim().min(1).max(255),
        mimeType: z.string().trim().min(1).max(150),
        size: z.number().int().positive().max(100 * 1024 * 1024),
        folderId: z.string().uuid().nullable().optional(),
    })
    .strict();

export const completeFileUploadSchema = z
    .object({
        fileId: z.string().uuid(),
    })
    .strict();

export const fileIdParamsSchema = z
    .object({
        projectId: z.string().uuid(),
        fileId: z.string().uuid(),
    })
    .strict();

export const listProjectFilesQuerySchema = z
    .object({
        folderId: z.string().uuid().optional(),
        root: z.enum(["true", "false"]).optional(),
    })
    .strict();

export type CreateFileUploadInput = z.infer<
    typeof createFileUploadSchema
>;
