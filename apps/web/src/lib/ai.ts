import { fetchWithSession } from "./api";

// Only decides what to show; the API checks access on every request.
export async function getAiEnabled(organizationId: string): Promise<boolean> {
  try {
    const res = await fetchWithSession(`/organizations/${organizationId}/ai`);
    return res.ok && (await res.json()).enabled === true;
  } catch {
    return false;
  }
}
