// Stands in for Voyage AI in the browser tests, so no test sends text out or costs money.
// Texts that share words get similar vectors.
import { createHash } from "node:crypto";
import http from "node:http";

export const VOYAGE_STUB_PORT = 4199;
const DIMENSIONS = 1024;

export function embedWords(text) {
  const vector = Array(DIMENSIONS).fill(0);
  vector[0] = 0.01; // never all zeros, which has no direction
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    vector[createHash("sha256").update(word).digest().readUInt16BE(0) % DIMENSIONS] += 1;
  }
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}

if (process.argv[1]?.endsWith("voyage-stub.mjs")) {
  http
    .createServer(async (req, res) => {
      if (req.url === "/health") return res.end("ok");
      if (req.method !== "POST" || req.url !== "/v1/embeddings") return res.writeHead(404).end();
      let body = "";
      for await (const part of req) body += part;
      const { input } = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: input.map((text, index) => ({ index, embedding: embedWords(text) })),
          usage: { total_tokens: input.length },
        })
      );
    })
    .listen(VOYAGE_STUB_PORT, "127.0.0.1");
}
