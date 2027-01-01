import { getTenantPrisma } from "../db";
import { embed, EmbeddingError } from "./voyage";

const CANDIDATES = 20;
const MAX_RESULTS = 10;
// Reciprocal Rank Fusion's usual constant: a passage both methods found beats one method's favorite.
const RANK_OFFSET = 60;
const EMBED_TIMEOUT_MS = 5000;

export interface SearchResult {
  fileId: string;
  fileName: string;
  projectId: string;
  projectName: string;
  page: number | null;
  heading: string | null;
  content: string;
}

// By meaning and by keyword, in one workspace. `mode` is for measuring each method on its own.
export async function searchDocuments(
  organizationId: string,
  query: string,
  mode: "hybrid" | "vector" | "keyword" = "hybrid"
): Promise<{ results: SearchResult[]; keywordOnly: boolean; embeddingError?: EmbeddingError }> {
  let vector: string | undefined;
  let tokens = 0;
  let embeddingError: EmbeddingError | undefined;
  if (mode !== "keyword") {
    try {
      const { embeddings, totalTokens } = await embed([query], "query", { timeoutMs: EMBED_TIMEOUT_MS });
      vector = JSON.stringify(embeddings[0]);
      tokens = totalTokens;
    } catch (error) {
      if (!(error instanceof EmbeddingError) || mode === "vector") throw error;
      embeddingError = error;
    }
  }

  const results = await getTenantPrisma(organizationId).$transaction(async (tx) => {
    if (tokens > 0) await tx.usageEvent.create({ data: { organizationId, metric: "AI_TOKENS", quantity: tokens } });

    // Exact search: there is no vector index, so the workspace filter cannot hide matches.
    // shortcut: reads every passage in the workspace. Measured with 20,000 passages: 0.8 s by meaning, 1.8 s by
    // keyword (RLS keeps Postgres from using the keyword index). Before workspaces pass about 3,000 passages,
    // store the tsvector in a column and add an HNSW index.
    const byMeaning = vector
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "DocumentChunk"
          WHERE "organizationId" = ${organizationId}
          ORDER BY "embedding" <=> ${vector}::vector, "id"
          LIMIT ${CANDIDATES}`
      : [];
    // plainto_tsquery requires every word; a question rarely has them all in one passage, so any will do.
    const byKeyword = mode === "vector"
      ? []
      : await tx.$queryRaw<{ id: string }[]>`
          SELECT c."id"
          FROM "DocumentChunk" c,
               CAST(replace(plainto_tsquery('english', ${query})::text, ' & ', ' | ') AS tsquery) AS words
          WHERE c."organizationId" = ${organizationId} AND to_tsvector('english', c."content") @@ words
          ORDER BY ts_rank_cd(to_tsvector('english', c."content"), words) DESC, c."id"
          LIMIT ${CANDIDATES}`;

    const scores = new Map<string, number>();
    for (const list of [byMeaning, byKeyword]) {
      list.forEach(({ id }, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RANK_OFFSET + rank + 1)));
    }
    const best = [...scores].sort((a, b) => b[1] - a[1]).slice(0, MAX_RESULTS).map(([id]) => id);

    const chunks = await tx.documentChunk.findMany({
      where: { id: { in: best }, organizationId },
      select: {
        id: true, page: true, heading: true, content: true,
        file: { select: { id: true, name: true, project: { select: { id: true, name: true } } } },
      },
    });
    return chunks
      .sort((a, b) => best.indexOf(a.id) - best.indexOf(b.id))
      .map(({ page, heading, content, file }) => ({
        fileId: file.id, fileName: file.name, projectId: file.project.id, projectName: file.project.name,
        page, heading, content,
      }));
  });
  return { results, keywordOnly: mode === "hybrid" && !vector, embeddingError };
}
