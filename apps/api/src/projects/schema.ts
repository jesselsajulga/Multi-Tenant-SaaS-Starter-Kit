import { z } from "zod";

const projectDescriptionSchema = z
  .string()
  .max(500, "Description must not exceed 500 characters")
  .nullable()
  .optional();

export const createProjectSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required"),
    description: projectDescriptionSchema,
  })
  .strict();

export const updateProjectSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").optional(),
    description: projectDescriptionSchema,
  })
  .strict()
  .refine(
    (data) => data.name !== undefined || data.description !== undefined,
    { message: "At least one field must be provided" }
  );
