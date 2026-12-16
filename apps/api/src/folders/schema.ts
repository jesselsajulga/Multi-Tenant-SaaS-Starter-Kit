import { z } from "zod";

export const createFolderSchema = z
    .object({
        name: z.string().trim().min(1, "Folder name is required").max(100),
        parentId: z.string().uuid().nullable().optional(),
    })
    .strict();

export const updateFolderSchema = z
    .object({
        name: z.string().trim().min(1, "Folder name is required").max(100).optional(),
        parentId: z.string().uuid().nullable().optional(),
    })
    .strict()
    .refine(
        (data) => data.name !== undefined || data.parentId !== undefined,
        { message: "At least one field must be provided" }
    );

export const listFoldersQuerySchema = z
    .object({
        parentId: z.string().uuid().optional(),
        all: z.enum(["true", "false"]).optional(),
    })
    .strict()
    .refine((data) => !(data.all === "true" && data.parentId), {
        message: "Cannot combine all=true with parentId",
    });
