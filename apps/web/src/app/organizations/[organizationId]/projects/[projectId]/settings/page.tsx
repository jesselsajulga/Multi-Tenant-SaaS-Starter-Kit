import { requireOrganizationAccess } from "@/lib/auth";
import { fetchWithSession } from "@/lib/api";
import { ProjectSettingsClient } from "@/components/projects/ProjectSettingsClient";

export default async function ProjectSettingsPage({
  params,
}: PageProps<"/organizations/[organizationId]/projects/[projectId]/settings">) {
  const { organizationId, projectId } = await params;
  const context = await requireOrganizationAccess(organizationId);

  // The layout already handled not-found; this only needs the current name.
  const res = await fetchWithSession(`/projects/${projectId}`, {
    headers: { "x-organization-id": organizationId },
  });
  if (!res.ok) {
    throw new Error("Failed to load project");
  }
  const { project } = (await res.json()) as { project: { name: string } };

  return (
    <ProjectSettingsClient
      organizationId={organizationId}
      projectId={projectId}
      initialName={project.name}
      canManage={context.role === "OWNER"}
    />
  );
}
