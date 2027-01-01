import { prisma } from "../db";
import { SafeMessageError } from "../storage/safe-error";

// The site-wide switch. Read on each call, so it also works as an off switch in tests.
export function aiEnabledForSite(): boolean {
  return process.env.AI_ENABLED === "true";
}

export function assertAiConfigured(): void {
  if (aiEnabledForSite() && !process.env.VOYAGE_API_KEY) {
    throw new SafeMessageError("AI_ENABLED is true, but VOYAGE_API_KEY is not set");
  }
}

export const AI_NOT_ENABLED = { error: "AI features are not enabled for this workspace", code: "AI_NOT_ENABLED" };

// Approval is written only by scripts/ai-access.ts. Not a feature flag: owners can edit those.
export async function hasAiAccess(organizationId: string): Promise<boolean> {
  if (!aiEnabledForSite()) return false;
  const access = await prisma.aiAccess.findUnique({ where: { organizationId } });
  return access?.enabled === true;
}
