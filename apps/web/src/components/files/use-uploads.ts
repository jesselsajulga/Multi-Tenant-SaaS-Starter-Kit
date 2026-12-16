"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiClient } from "@/lib/api-client";
import { uploadMimeType, validateUploadFile } from "@/lib/files";
import { useToast } from "@/components/ui/toast";

export type UploadStatus = "queued" | "uploading" | "completing" | "done" | "failed" | "cancelled";
export type UploadItem = {
  id: string;
  file: File;
  folderId: string | null;
  status: UploadStatus;
  progress: number;
  error?: string;
};

const NETWORK_ERROR = "Upload failed. Check your connection and retry.";
const REJECTED_ERROR = "Upload was rejected by storage. Retry to get a new upload link.";

type PutFailure = "network" | "rejected" | "aborted";

// XHR, not fetch: fetch has no upload progress events.
function putFile(url: string, file: File, contentType: string, onProgress: (pct: number) => void) {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<void>((resolve, reject) => {
    xhr.open("PUT", url);
    // Only the signed Content-Type; the browser sets Content-Length from the File body.
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject("rejected" as PutFailure));
    xhr.onerror = () => reject("network" as PutFailure);
    xhr.onabort = () => reject("aborted" as PutFailure);
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

const ACTIVE: UploadStatus[] = ["queued", "uploading", "completing"];

export function useUploads({ organizationId, projectId, folderId }: {
  organizationId: string;
  projectId: string;
  folderId: string | null;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [items, setItems] = useState<UploadItem[]>([]);
  const itemsRef = useRef<UploadItem[]>([]);
  const running = useRef(false);
  const aborts = useRef(new Map<string, () => void>());
  const batch = useRef({ total: 0, done: 0 });

  // The ref is the source of truth so the sequential loop sees changes immediately.
  const commit = useCallback((change: (current: UploadItem[]) => UploadItem[]) => {
    itemsRef.current = change(itemsRef.current);
    setItems(itemsRef.current);
  }, []);

  const update = useCallback(
    (id: string, patch: Partial<UploadItem>) =>
      commit((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item))),
    [commit]
  );

  const statusOf = (id: string) => itemsRef.current.find((item) => item.id === id)?.status;

  const uploadOne = useCallback(
    async (item: UploadItem): Promise<UploadStatus> => {
      const headers = { "x-organization-id": organizationId };
      const fail = (error: string) => {
        update(item.id, { status: "failed", error });
        return "failed" as const;
      };

      const created = await apiClient(`/projects/${projectId}/files/upload-url`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: item.file.name,
          originalName: item.file.name,
          mimeType: uploadMimeType(item.file.type),
          size: item.file.size,
          folderId: item.folderId,
        }),
      });
      if (statusOf(item.id) === "cancelled") return "cancelled";
      if (created.error) return fail(created.error);

      const contentType = created.uploadHeaders?.["Content-Type"] ?? uploadMimeType(item.file.type);
      const put = putFile(created.uploadUrl, item.file, contentType, (progress) => update(item.id, { progress }));
      aborts.current.set(item.id, put.abort);
      try {
        await put.promise;
      } catch (reason) {
        if (reason === "aborted") return "cancelled";
        return fail(reason === "network" ? NETWORK_ERROR : REJECTED_ERROR);
      } finally {
        aborts.current.delete(item.id);
      }

      update(item.id, { status: "completing", progress: 100 });
      const completed = await apiClient(`/projects/${projectId}/files/complete`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fileId: created.file.id }),
      });
      if (completed.error) return fail(completed.error);

      update(item.id, { status: "done" });
      return "done";
    },
    [organizationId, projectId, update]
  );

  const pump = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      // shortcut: one file at a time; raise concurrency to ~3 if users upload many small files.
      for (;;) {
        const next = itemsRef.current.find((item) => item.status === "queued");
        if (!next) break;
        update(next.id, { status: "uploading", progress: 0, error: undefined });
        try {
          if ((await uploadOne(next)) === "done") batch.current.done++;
        } catch {
          // Never leave the queue stuck on an unexpected error.
          update(next.id, { status: "failed", error: "Upload failed. Retry to try again." });
        }
      }
    } finally {
      running.current = false;
    }

    const { total, done } = batch.current;
    batch.current = { total: 0, done: 0 };
    if (total === 0) return;
    if (done > 0) router.refresh();
    toast({
      title: done === total ? `${total} files uploaded` : `${done} of ${total} files uploaded`,
      variant: done === 0 ? "destructive" : "default",
    });
  }, [router, toast, update, uploadOne]);

  const add = useCallback(
    (files: FileList | File[]) => {
      const added = Array.from(files).map((file): UploadItem => {
        const error = validateUploadFile(file) ?? undefined;
        return {
          id: crypto.randomUUID(),
          file,
          folderId,
          status: error ? "failed" : "queued",
          progress: 0,
          error,
        };
      });
      if (added.length === 0) return;
      batch.current.total += added.length;
      commit((current) => [...current, ...added]);
      void pump();
    },
    [commit, folderId, pump]
  );

  const cancel = useCallback(
    (id: string) => {
      if (statusOf(id) === "completing") return;
      update(id, { status: "cancelled" });
      aborts.current.get(id)?.();
    },
    [update]
  );

  const retry = useCallback(
    (id: string) => {
      const item = itemsRef.current.find((candidate) => candidate.id === id);
      if (!item || validateUploadFile(item.file)) return;
      batch.current.total++;
      update(id, { status: "queued", progress: 0, error: undefined });
      void pump();
    },
    [pump, update]
  );

  const remove = useCallback(
    (id: string) => commit((current) => current.filter((item) => item.id !== id || ACTIVE.includes(item.status))),
    [commit]
  );

  const clearDone = useCallback(
    () => commit((current) => current.filter((item) => ACTIVE.includes(item.status) || item.status === "failed")),
    [commit]
  );

  const busy = items.some((item) => ACTIVE.includes(item.status));
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  return { items, add, cancel, retry, remove, clearDone };
}
