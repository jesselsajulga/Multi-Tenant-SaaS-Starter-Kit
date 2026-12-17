import Link from "next/link";
import { FolderKanban } from "lucide-react";
import { requireSession } from "@/lib/auth";
import { fetchWithSession } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { ProjectTabs } from "@/components/projects/ProjectTabs";

export default async function ProjectLayout({
  children,
  params,
}: LayoutProps<"/organizations/[organizationId]/projects/[projectId]">) {
  const { organizationId, projectId } = await params;
  await requireSession();

  const res = await fetchWithSession(`/projects/${projectId}`, {
    headers: { "x-organization-id": organizationId },
  });
  const projectsHref = `/organizations/${organizationId}/projects`;

  // 403: a non-member. The workspace layout redirects them, but this layout renders in parallel.
  if (res.status === 404 || res.status === 400 || res.status === 403) {
    return (
      <EmptyState
        icon={FolderKanban}
        title="Project not found"
        description="The project you are looking for doesn't exist or you don't have permission to access it."
        action={
          <Button asChild variant="outline">
            <Link href={projectsHref}>Back to projects</Link>
          </Button>
        }
      />
    );
  }

  if (!res.ok) {
    throw new Error("Failed to load project");
  }

  const { project } = (await res.json()) as {
    project: { name: string; description: string | null };
  };

  return (
    <div>
      <PageHeader
        title={project.name}
        description={project.description ?? undefined}
        breadcrumbs={[{ label: "Projects", href: projectsHref }, { label: project.name }]}
        className="pb-4"
      />
      <ProjectTabs organizationId={organizationId} projectId={projectId} />
      <div className="pt-6">{children}</div>
    </div>
  );
}
