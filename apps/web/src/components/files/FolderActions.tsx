"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { FolderInput, FolderPlus, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { buildFolderOptions, type FolderNode, type FolderOption } from "@/lib/files";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useToast } from "@/components/ui/toast";

type Scope = { organizationId: string; projectId: string };

function folderApi({ organizationId, projectId }: Scope, path: string, init?: RequestInit) {
  return apiClient(`/projects/${projectId}/folders${path}`, {
    ...init,
    headers: { "x-organization-id": organizationId, ...init?.headers },
  });
}

// Dialogs below are opened by setting `open` from a menu or button, and Radix only calls
// onOpenChange for its own triggers. So each is mounted only while open: state starts fresh
// and data loads on mount.

// Shared form for "New folder" and "Rename".
function FolderNameDialog({
  open,
  onOpenChange,
  title,
  initialName,
  submitLabel,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  initialName: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<string | null>;
}) {
  const [name, setName] = useState(initialName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (!pending) onOpenChange(next);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || pending) return;
    setPending(true);
    setError(null);
    const failure = await onSubmit(trimmed);
    setPending(false);
    if (failure) {
      setError(failure);
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[425px]" showCloseButton={!pending}>
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="sr-only">Enter a folder name.</DialogDescription>
          </DialogHeader>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <div className="space-y-1.5">
            <label htmlFor="folder-name" className="text-sm font-medium text-foreground">
              Folder name
            </label>
            <Input
              id="folder-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={100}
              required
              autoFocus
              disabled={pending}
            />
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !name.trim()}>
              {pending && <Spinner size="sm" className="mr-1.5" />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewFolderButton({ organizationId, projectId, parentId }: Scope & { parentId: string | null }) {
  const router = useRouter();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);

  const create = async (name: string) => {
    const res = await folderApi({ organizationId, projectId }, "", {
      method: "POST",
      body: JSON.stringify({ name, parentId }),
    });
    if (res.error) return res.error as string;
    toast({ title: "Folder created" });
    router.refresh();
    return null;
  };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <FolderPlus className="mr-2 h-4 w-4" aria-hidden="true" /> New folder
      </Button>
      {open && (
        <FolderNameDialog
          open
          onOpenChange={setOpen}
          title="New folder"
          initialName=""
          submitLabel="Create folder"
          onSubmit={create}
        />
      )}
    </>
  );
}

const ROOT = "__root__";

function MoveFolderDialog({
  scope,
  folder,
  open,
  onOpenChange,
}: {
  scope: Scope;
  folder: FolderNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [options, setOptions] = useState<FolderOption[] | null>(null);
  const [target, setTarget] = useState(folder.parentId ?? ROOT);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { organizationId, projectId } = scope;

  useEffect(() => {
    let active = true;
    folderApi({ organizationId, projectId }, "?all=true").then((res) => {
      if (!active) return;
      if (res.error) setError(res.error);
      else setOptions(buildFolderOptions(res.folders as FolderNode[], folder.id));
    });
    return () => {
      active = false;
    };
  }, [organizationId, projectId, folder.id]);

  const handleOpenChange = (next: boolean) => {
    if (!pending) onOpenChange(next);
  };

  const unchanged = target === (folder.parentId ?? ROOT);

  const move = async () => {
    setPending(true);
    setError(null);
    const res = await folderApi(scope, `/${folder.id}`, {
      method: "PUT",
      body: JSON.stringify({ parentId: target === ROOT ? null : target }),
    });
    setPending(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    onOpenChange(false);
    toast({ title: "Folder moved" });
    router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[425px]" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>Move &apos;{folder.name}&apos;</DialogTitle>
          <DialogDescription>Choose where this folder should go.</DialogDescription>
        </DialogHeader>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="space-y-1.5">
          <label htmlFor="move-target" className="text-sm font-medium text-foreground">
            Destination
          </label>
          {options === null && !error ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" /> Loading folders…
            </p>
          ) : (
            <Select value={target} onValueChange={setTarget} disabled={pending || options === null}>
              <SelectTrigger id="move-target">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-w-(--radix-select-trigger-width)">
                <SelectItem value={ROOT}>Project root</SelectItem>
                {options?.map((option) => (
                  <SelectItem key={option.id} value={option.id} disabled={option.disabled}>
                    <span style={{ paddingLeft: `${(option.depth + 1) * 12}px` }}>{option.name}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={pending}>
            Cancel
          </Button>
          <Button type="button" onClick={move} disabled={pending || unchanged || options === null}>
            {pending && <Spinner size="sm" className="mr-1.5" />}
            Move folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function deleteDescription(summary: { folderCount: number; fileCount: number } | null) {
  if (!summary) return "Checking what's inside…";
  if (summary.folderCount === 0 && summary.fileCount === 0) return "This folder is empty.";
  return `This deletes ${summary.folderCount} folders and ${summary.fileCount} files. This can't be undone.`;
}

export function FolderRowActions({ organizationId, projectId, folder }: Scope & { folder: FolderNode }) {
  const scope = { organizationId, projectId };
  const router = useRouter();
  const { toast } = useToast();
  const [dialog, setDialog] = useState<"rename" | "move" | "delete" | null>(null);
  const [summary, setSummary] = useState<{ folderCount: number; fileCount: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rename = async (name: string) => {
    const res = await folderApi(scope, `/${folder.id}`, { method: "PUT", body: JSON.stringify({ name }) });
    if (res.error) return res.error as string;
    toast({ title: "Folder renamed" });
    router.refresh();
    return null;
  };

  const openDelete = async () => {
    setDialog("delete");
    setSummary(null);
    setError(null);
    const res = await folderApi(scope, `/${folder.id}/contents-summary`);
    if (res.error) {
      setError(res.error);
      return;
    }
    setSummary({ folderCount: res.folderCount, fileCount: res.fileCount });
  };

  const remove = async () => {
    setDeleting(true);
    setError(null);
    const res = await folderApi(scope, `/${folder.id}`, { method: "DELETE" });
    setDeleting(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setDialog(null);
    toast({ title: "Folder deleted" });
    router.refresh();
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`Actions for ${folder.name}`}>
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setDialog("rename")}>
            <Pencil className="mr-2 h-4 w-4" aria-hidden="true" /> Rename
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog("move")}>
            <FolderInput className="mr-2 h-4 w-4" aria-hidden="true" /> Move
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={openDelete} className="text-red-600">
            <Trash2 className="mr-2 h-4 w-4" aria-hidden="true" /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog === "rename" && (
        <FolderNameDialog
          open
          onOpenChange={(open) => setDialog(open ? "rename" : null)}
          title="Rename folder"
          initialName={folder.name}
          submitLabel="Rename folder"
          onSubmit={rename}
        />
      )}
      {dialog === "move" && (
        <MoveFolderDialog
          scope={scope}
          folder={folder}
          open
          onOpenChange={(open) => setDialog(open ? "move" : null)}
        />
      )}
      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={(open) => setDialog(open ? "delete" : null)}
        title={`Delete '${folder.name}'?`}
        description={deleteDescription(summary)}
        confirmLabel="Delete folder"
        loadingLabel="Deleting…"
        isLoading={deleting}
        error={error}
        onConfirm={remove}
      />
    </>
  );
}
