import { z } from "zod";
import { SafeMessageError } from "../storage/safe-error";

export const EMBEDDING_MODEL = "voyage-4";
export const EMBEDDING_DIMENSIONS = 1024;

// Never carries the response body or the cause: Voyage's errors can quote the text that was sent.
export class EmbeddingError extends SafeMessageError {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "EmbeddingError";
  }
}

const responseSchema = z.object({
  data: z.array(z.object({
    index: z.number().int(),
    embedding: z.array(z.number()).length(EMBEDDING_DIMENSIONS),
  })),
  usage: z.object({ total_tokens: z.number().int().nonnegative() }),
});

export async function embed(
  texts: string[],
  inputType: "document" | "query",
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }
): Promise<{ embeddings: number[][]; totalTokens: number }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let status: number;
  let body: unknown;
  try {
    const response = await fetch(`${process.env.VOYAGE_API_URL || "https://api.voyageai.com/v1"}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.VOYAGE_API_KEY}` },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input: texts,
        input_type: inputType,
        output_dimension: EMBEDDING_DIMENSIONS,
        truncation: false,
      }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    status = response.status;
    body = response.ok ? await response.json() : await response.body?.cancel();
  } catch {
    throw new EmbeddingError(timeout.aborted ? "Voyage did not answer in time" : "Voyage could not be reached", true);
  }

  if (status !== 200) {
    // A refused key is the operator's to fix, not a fault of the document being indexed.
    const retryable = [401, 403, 429].includes(status) || status >= 500;
    throw new EmbeddingError(`Voyage answered with status ${status}`, retryable);
  }

  const parsed = responseSchema.safeParse(body);
  const embeddings: number[][] = [];
  if (parsed.success) for (const { index, embedding } of parsed.data.data) embeddings[index] = embedding;
  if (!parsed.success || parsed.data.data.length !== texts.length || texts.some((_, i) => !embeddings[i])) {
    throw new EmbeddingError("Voyage returned an unexpected response", true);
  }
  return { embeddings, totalTokens: parsed.data.usage.total_tokens };
}
