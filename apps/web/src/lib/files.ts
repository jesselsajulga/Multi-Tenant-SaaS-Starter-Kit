// Pure helpers for the project files UI. No imports, so `node --test` can load this file.

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_NAME_LENGTH = 255; // API schema limit (string length, as zod counts it)

export function validateUploadFile(file: { name: string; size: number }): string | null {
    if (file.size === 0) return `${file.name} is empty`;
    if (file.size > MAX_UPLOAD_BYTES) return `${file.name} is larger than 100 MB`;
    if (file.name.length > MAX_NAME_LENGTH) {
        return `${file.name} has a name longer than ${MAX_NAME_LENGTH} characters`;
    }
    return null;
}

export function uploadMimeType(type: string): string {
    return type || "application/octet-stream";
}

const UNITS = ["B", "KB", "MB", "GB"];

export function formatBytes(bytes: number): string {
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < UNITS.length - 1) {
        value /= 1024;
        unit++;
    }
    const rounded = unit === 0 ? String(value) : String(Math.round(value * 10) / 10);
    return `${rounded} ${UNITS[unit]}`;
}

export function sortEntries<T extends { name: string }>(items: T[]): T[] {
    return [...items].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true })
    );
}

export type FolderNode = { id: string; name: string; parentId: string | null };
export type FolderOption = { id: string; name: string; depth: number; disabled: boolean };

// Depth-first list for the Move dialog; a folder can't move into itself or its subfolders.
export function buildFolderOptions(folders: FolderNode[], movingId?: string): FolderOption[] {
    const children = new Map<string | null, FolderNode[]>();
    for (const folder of folders) {
        const siblings = children.get(folder.parentId) ?? [];
        siblings.push(folder);
        children.set(folder.parentId, siblings);
    }

    const options: FolderOption[] = [];
    const visit = (parentId: string | null, depth: number, insideMoving: boolean) => {
        for (const folder of sortEntries(children.get(parentId) ?? [])) {
            const disabled = insideMoving || folder.id === movingId;
            options.push({ id: folder.id, name: folder.name, depth, disabled });
            visit(folder.id, depth + 1, disabled);
        }
    };
    visit(null, 0, false);
    return options;
}

// "3 hours ago", "yesterday"; the absolute date goes in the element's title.
export function relativeTime(date: Date, now: Date = new Date()): string {
    const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);
    if (seconds < 60) return "just now";
    const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return format.format(-minutes, "minute");
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return format.format(-hours, "hour");
    const days = Math.floor(hours / 24);
    if (days < 30) return format.format(-days, "day");
    const months = Math.floor(days / 30);
    if (months < 12) return format.format(-months, "month");
    return format.format(-Math.floor(months / 12), "year");
}

export type FileIndex = { status: "PENDING" | "PROCESSING" | "READY" | "FAILED"; failureCode: string | null };

const INDEX_FAILURES: Record<string, string> = {
    TOO_LARGE: "The file is over 20 MB.",
    NO_TEXT: "No text was found. Scanned documents aren't supported.",
    PASSWORD_PROTECTED: "The file is password protected.",
    UNREADABLE: "The file could not be read.",
    TOO_MUCH_TEXT: "The document is too long.",
};

// Null when the workspace has no AI access or the file type is not supported.
export function indexStatus(index: FileIndex | null | undefined) {
    if (!index) return null;
    if (index.status === "READY") return { label: "Searchable", variant: "success" as const, reason: null };
    if (index.status !== "FAILED") return { label: "Processing", variant: "secondary" as const, reason: null };
    const reason = INDEX_FAILURES[index.failureCode ?? ""] ?? "Processing failed. Try again.";
    return { label: "Not searchable", variant: "warning" as const, reason };
}
