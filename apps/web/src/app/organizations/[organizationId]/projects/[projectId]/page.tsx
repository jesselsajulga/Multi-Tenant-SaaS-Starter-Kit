import Link from "next/link";
import { FolderX } from "lucide-react";
import { fetchWithSession } from "@/lib/api";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { FileBrowser } from "@/components/files/FileBrowser";
import { projectPath, type Crumb, type FileItem, type FolderItem } from "@/components/files/types";

const MAX_DEPTH = 50;

export default async function ProjectFilesPage({
  params,
  searchParams,
}: PageProps<"/organizations/[organizationId]/projects/[projectId]">) {
  const { organizationId, projectId } = await params;
  const { folder } = await searchParams;
  const folderId = typeof folder === "string" && folder ? folder : null;

  const headers = { "x-organization-id": organizationId };
  const base = `/projects/${projectId}`;
  const [foldersRes, filesRes] = await Promise.all([
    fetchWithSession(`${base}/folders${folderId ? `?parentId=${encodeURIComponent(folderId)}` : ""}`, { headers }),
    fetchWithSession(`${base}/files?${folderId ? `folderId=${encodeURIComponent(folderId)}` : "root=true"}`, { headers }),
  ]);

  // Either request can be the first to see a folder deleted mid-load.
  const gone = (res: Response) => res.status === 400 || res.status === 404;
  if (folderId && (gone(foldersRes) || gone(filesRes))) {
    return (
      <EmptyState
        icon={FolderX}
        title="Folder not found"
        description="This folder doesn't exist anymore or you don't have access to it."
        action={
          <Button asChild variant="outline">
            <Link href={projectPath(organizationId, projectId)}>Back to project root</Link>
          </Button>
        }
      />
    );
  }

  // A non-member: the layouts above (rendered in parallel) redirect or show "Project not found".
  if (foldersRes.status === 403 || filesRes.status === 403) return null;

  if (!foldersRes.ok || !filesRes.ok) {
    throw new Error("Failed to load files");
  }

  const { folders } = (await foldersRes.json()) as { folders: FolderItem[] };
  const { files } = (await filesRes.json()) as { files: FileItem[] };

  // shortcut: one request per level of nesting; add an ancestors endpoint if trees get deep.
  const trail: Crumb[] = [];
  for (let id = folderId; id && trail.length < MAX_DEPTH; ) {
    const res = await fetchWithSession(`${base}/folders/${id}`, { headers });
    if (!res.ok) break;
    const { folder: current } = (await res.json()) as { folder: FolderItem };
    trail.unshift({ id: current.id, name: current.name });
    id = current.parentId;
  }

  return (
    <FileBrowser
      organizationId={organizationId}
      projectId={projectId}
      folderId={folderId}
      trail={trail}
      folders={folders}
      files={files}
    />
  );
}
