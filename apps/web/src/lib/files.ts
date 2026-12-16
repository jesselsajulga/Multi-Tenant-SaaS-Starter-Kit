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
