"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Download, MoreHorizontal, RotateCw, Trash2 } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/ui/toast";
import type { FileItem } from "./types";

export async function downloadFile(organizationId: string, projectId: string, fileId: string) {
  const res = await apiClient(`/projects/${projectId}/files/${fileId}/download-url`, {
    headers: { "x-organization-id": organizationId },
  });
  if (res.error || !res.downloadUrl) {
    return res.error || "Couldn't start the download";
  }
  // The URL is signed as an attachment, so this downloads instead of navigating away.
  window.location.assign(res.downloadUrl);
  return null;
}

export function FileRowActions({
  organizationId,
  projectId,
  file,
}: {
  organizationId: string;
  projectId: string;
  file: FileItem;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleDownload = async () => {
    const failure = await downloadFile(organizationId, projectId, file.id);
    if (failure) toast({ title: failure, variant: "destructive" });
  };

  const handleReindex = async () => {
    const res = await apiClient(`/projects/${projectId}/files/${file.id}/reindex`, {
      method: "POST",
      headers: { "x-organization-id": organizationId },
    });
    if (res.error) toast({ title: res.error, variant: "destructive" });
    else toast({ title: "Processing started again" });
    router.refresh();
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    const res = await apiClient(`/projects/${projectId}/files/${file.id}`, {
      method: "DELETE",
      headers: { "x-organization-id": organizationId },
    });
    setDeleting(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setConfirmOpen(false);
    toast({ title: "File deleted" });
    router.refresh();
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`Actions for ${file.name}`}>
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={handleDownload}>
            <Download className="mr-2 h-4 w-4" aria-hidden="true" /> Download
          </DropdownMenuItem>
          {file.index?.status === "FAILED" && (
            <DropdownMenuItem onSelect={handleReindex}>
              <RotateCw className="mr-2 h-4 w-4" aria-hidden="true" /> Retry processing
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setConfirmOpen(true)} className="text-red-600">
            <Trash2 className="mr-2 h-4 w-4" aria-hidden="true" /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) setError(null);
        }}
        title={`Delete '${file.name}'?`}
        description="This file will be permanently deleted. This can't be undone."
        confirmLabel="Delete file"
        loadingLabel="Deleting…"
        isLoading={deleting}
        error={error}
        onConfirm={handleDelete}
      />
    </>
  );
}
