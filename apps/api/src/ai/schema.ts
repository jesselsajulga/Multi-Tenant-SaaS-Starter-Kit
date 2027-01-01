import { z } from "zod";

export const aiOrgParamsSchema = z.object({ organizationId: z.string().uuid() }).strict();
