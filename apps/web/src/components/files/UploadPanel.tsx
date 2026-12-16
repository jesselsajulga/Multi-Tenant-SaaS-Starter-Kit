"use client";

import { CheckCircle2, RotateCw, X } from "lucide-react";
import { formatBytes, validateUploadFile } from "@/lib/files";
import { Button } from "@/components/ui/button";
import type { UploadItem } from "./use-uploads";

const STATUS_TEXT: Record<UploadItem["status"], string> = {
  queued: "Waiting…",
  uploading: "Uploading",
  completing: "Finishing…",
  done: "Uploaded",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function UploadPanel({
  items,
  onCancel,
  onRetry,
  onRemove,
  onClearDone,
}: {
  items: UploadItem[];
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
  onClearDone: () => void;
}) {
  if (items.length === 0) return null;
  const finished = items.filter((item) => item.status === "done" || item.status === "cancelled").length;

  return (
    <section aria-label="Uploads" className="rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-4 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Uploads ({items.length})
        </h2>
        {finished > 0 && (
          <Button variant="ghost" size="sm" onClick={onClearDone}>
            Clear finished
          </Button>
        )}
      </div>
      <ul>
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-3 border-b border-border px-4 py-2.5 text-sm last:border-b-0">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate font-medium text-foreground" title={item.file.name}>
                  {item.file.name}
                </span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{formatBytes(item.file.size)}</span>
              </div>
              {item.status === "uploading" ? (
                <div className="mt-1.5 flex items-center gap-2">
                  <div
                    role="progressbar"
                    aria-label={`Uploading ${item.file.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={item.progress}
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full bg-primary transition-[width] motion-reduce:transition-none"
                      style={{ width: `${item.progress}%` }}
                    />
                  </div>
                  <span className="w-9 text-right font-mono text-xs text-muted-foreground">{item.progress}%</span>
                </div>
              ) : (
                <p className={item.status === "failed" ? "mt-0.5 text-xs text-red-700" : "mt-0.5 text-xs text-muted-foreground"}>
                  {item.status === "done" && <CheckCircle2 className="mr-1 inline h-3.5 w-3.5 text-success" aria-hidden="true" />}
                  {item.status === "failed" ? item.error ?? STATUS_TEXT.failed : STATUS_TEXT[item.status]}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {(item.status === "queued" || item.status === "uploading") && (
                <Button variant="ghost" size="sm" onClick={() => onCancel(item.id)} aria-label={`Cancel upload of ${item.file.name}`}>
                  Cancel
                </Button>
              )}
              {item.status === "failed" && validateUploadFile(item.file) === null && (
                <Button variant="outline" size="sm" onClick={() => onRetry(item.id)} aria-label={`Retry upload of ${item.file.name}`}>
                  <RotateCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Retry
                </Button>
              )}
              {(item.status === "failed" || item.status === "cancelled" || item.status === "done") && (
                <Button variant="ghost" size="icon" onClick={() => onRemove(item.id)} aria-label={`Remove ${item.file.name} from the list`}>
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
