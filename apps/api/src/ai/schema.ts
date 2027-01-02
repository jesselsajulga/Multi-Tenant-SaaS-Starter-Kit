import { z } from "zod";

export const aiOrgParamsSchema = z.object({ organizationId: z.string().uuid() }).strict();

// Postgres text cannot hold NUL or half of a surrogate pair, but JSON strings can.
export const searchSchema = z
  .object({
    query: z
      .string()
      .max(500)
      .transform((query) => Buffer.from(query.replaceAll("\0", ""), "utf8").toString("utf8").trim())
      .pipe(z.string().min(1)),
  })
  .strict();
