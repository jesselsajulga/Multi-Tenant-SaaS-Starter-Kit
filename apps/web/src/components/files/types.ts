import type { FileIndex } from "@/lib/files";

export type FolderItem = { id: string; name: string; parentId: string | null; createdAt: string };
export type FileItem = { id: string; name: string; size: number; mimeType: string; createdAt: string; index?: FileIndex | null };
export type Crumb = { id: string; name: string };

export function projectPath(organizationId: string, projectId: string, folderId?: string | null) {
  const base = `/organizations/${organizationId}/projects/${projectId}`;
  return folderId ? `${base}?folder=${folderId}` : base;
}
