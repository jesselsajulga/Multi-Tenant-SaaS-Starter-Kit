"use client";

import { useRef } from "react";
import Link from "next/link";
import { ChevronRight, File as FileIcon, Folder, FolderOpen, Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { useToast } from "@/components/ui/toast";
import { formatBytes, indexStatus, relativeTime, sortEntries } from "@/lib/files";
import { downloadFile, FileRowActions } from "./FileRowActions";
import { FolderRowActions, NewFolderButton } from "./FolderActions";
import { UploadPanel } from "./UploadPanel";
import { useUploads } from "./use-uploads";
import { projectPath, type Crumb, type FileItem, type FolderItem } from "./types";

export interface FileBrowserProps {
  organizationId: string;
  projectId: string;
  folderId: string | null;
  trail: Crumb[];
  folders: FolderItem[];
  files: FileItem[];
}

function Timestamp({ value }: { value: string }) {
  const date = new Date(value);
  return (
    // Relative text differs between server and client render by design.
    <time dateTime={value} title={date.toLocaleString()} suppressHydrationWarning>
      {relativeTime(date)}
    </time>
  );
}

function SearchStatus({ file }: { file: FileItem }) {
  const status = indexStatus(file.index);
  if (!status) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 pl-6 text-xs text-muted-foreground">
      <Badge variant={status.variant}>{status.label}</Badge>
      {status.reason}
    </div>
  );
}

export function FileBrowser({ organizationId, projectId, folderId, trail, folders, files }: FileBrowserProps) {
  const { toast } = useToast();
  const uploads = useUploads({ organizationId, projectId, folderId });
  const fileInput = useRef<HTMLInputElement>(null);
  const sortedFolders = sortEntries(folders);
  const sortedFiles = sortEntries(files);
  const isEmpty = sortedFolders.length === 0 && sortedFiles.length === 0;

  const handleDownload = async (file: FileItem) => {
    const failure = await downloadFile(organizationId, projectId, file.id);
    if (failure) toast({ title: failure, variant: "destructive" });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <nav aria-label="Folder" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
          {trail.length === 0 ? (
            <span className="font-medium text-foreground" aria-current="page">All files</span>
          ) : (
            <Link href={projectPath(organizationId, projectId)} className="text-muted-foreground hover:text-foreground">
              All files
            </Link>
          )}
          {trail.map((crumb, index) => {
            const isLast = index === trail.length - 1;
            return (
              <span key={crumb.id} className="flex min-w-0 items-center gap-1">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                {isLast ? (
                  <span className="max-w-[200px] truncate font-medium text-foreground" title={crumb.name} aria-current="page">
                    {crumb.name}
                  </span>
                ) : (
                  <Link
                    href={projectPath(organizationId, projectId, crumb.id)}
                    className="max-w-[200px] truncate text-muted-foreground hover:text-foreground"
                    title={crumb.name}
                  >
                    {crumb.name}
                  </Link>
                )}
              </span>
            );
          })}
        </nav>
        <div className="flex shrink-0 items-center gap-2">
          <NewFolderButton organizationId={organizationId} projectId={projectId} parentId={folderId} />
          <Button onClick={() => fileInput.current?.click()}>
            <Upload className="mr-2 h-4 w-4" aria-hidden="true" /> Upload
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              if (event.target.files) uploads.add(event.target.files);
              event.target.value = ""; // allow picking the same file again
            }}
          />
        </div>
      </div>

      <UploadPanel
        items={uploads.items}
        onCancel={uploads.cancel}
        onRetry={uploads.retry}
        onRemove={uploads.remove}
        onClearDone={uploads.clearDone}
      />

      {isEmpty ? (
        <EmptyState
          icon={FolderOpen}
          title="This folder is empty"
          description="Upload files or create a folder to get started."
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-card">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs uppercase tracking-wider text-muted-foreground">
                <th scope="col" className="px-4 py-2.5 font-medium">Name</th>
                <th scope="col" className="hidden px-4 py-2.5 font-medium sm:table-cell">Size</th>
                <th scope="col" className="hidden px-4 py-2.5 font-medium sm:table-cell">Added</th>
                <th scope="col" className="w-12 px-2 py-2.5"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {sortedFolders.map((folder) => (
                <tr key={folder.id} className="border-b border-border last:border-b-0 hover:bg-muted">
                  <td className="max-w-0 px-4 py-2.5">
                    <Link
                      href={projectPath(organizationId, projectId, folder.id)}
                      className="flex min-w-0 items-center gap-2 font-medium text-foreground hover:underline"
                      title={folder.name}
                    >
                      <Folder className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{folder.name}</span>
                    </Link>
                  </td>
                  <td className="hidden px-4 py-2.5 text-muted-foreground sm:table-cell">—</td>
                  <td className="hidden px-4 py-2.5 text-muted-foreground sm:table-cell">
                    <Timestamp value={folder.createdAt} />
                  </td>
                  <td className="px-2 py-1.5 text-right">
                    <FolderRowActions organizationId={organizationId} projectId={projectId} folder={folder} />
                  </td>
                </tr>
              ))}
              {sortedFiles.map((file) => (
                <tr key={file.id} className="border-b border-border last:border-b-0 hover:bg-muted">
                  <td className="max-w-0 px-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => handleDownload(file)}
                      className="flex w-full min-w-0 items-center gap-2 text-left text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      title={`Download ${file.name}`}
                    >
                      <FileIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{file.name}</span>
                    </button>
                    <SearchStatus file={file} />
                  </td>
                  <td className="hidden px-4 py-2.5 font-mono text-xs text-muted-foreground sm:table-cell">
                    {formatBytes(file.size)}
                  </td>
                  <td className="hidden px-4 py-2.5 text-muted-foreground sm:table-cell">
                    <Timestamp value={file.createdAt} />
                  </td>
                  <td className="px-2 py-1.5 text-right">
                    <FileRowActions organizationId={organizationId} projectId={projectId} file={file} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
