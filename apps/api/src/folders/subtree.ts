type FolderLink = { id: string; parentId: string | null };

// Ids of rootId and all its descendants. Built from one tenant-scoped findMany of the
// project's folders instead of a recursive CTE: $queryRaw would bypass the tenant RLS wrapper.
export function collectFolderSubtree(folders: FolderLink[], rootId: string): string[] {
    const children = new Map<string, string[]>();
    for (const folder of folders) {
        if (!folder.parentId) continue;
        const list = children.get(folder.parentId) ?? [];
        list.push(folder.id);
        children.set(folder.parentId, list);
    }

    const ids = [rootId];
    for (let i = 0; i < ids.length; i++) {
        ids.push(...(children.get(ids[i]) ?? []));
    }
    return ids;
}
