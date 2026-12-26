// bge-m3 from YOUR machine, through the Workers AI REST API (field guide F4):
//   POST https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run/@cf/baai/bge-m3
// Used by npm run embed and npm run eval:retrieval. The Worker uses the AI
// binding instead (src/search/embed.ts) and needs no token.
//
// The token lives in .dev.vars.embeddings (git-ignored), made by you:
//   CLOUDFLARE_ACCOUNT_ID=...
//   WORKERS_AI_API_TOKEN=...   (a token with Workers AI - Read and Edit, nothing else)
// It is deliberately NOT called CLOUDFLARE_API_TOKEN: cf uses a token by that
// name, from the environment or a .env file, for deploys too, and this token
// must never be able to deploy anything. Nothing here prints the token.
import { BGE_M3, type Embedder, MAX_TEXTS_PER_CALL, checkVectors, testEmbedder } from "../src/search/embed.ts";
import { readEnvFile } from "./env-file.ts";

const FILE = ".dev.vars.embeddings";

function restEmbedder(accountId: string, token: string): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${BGE_M3}`;
  return {
    model: BGE_M3,
    async embed(texts) {
      const vectors: number[][] = [];
      // In batches, so one call never sends more than the embedder allows.
      for (let i = 0; i < texts.length; i += MAX_TEXTS_PER_CALL) {
        const batch = texts.slice(i, i + MAX_TEXTS_PER_CALL);
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: { code?: number; message?: string }[] } | null;
        if (!response.ok || !body?.success) {
          // Cloudflare's error codes and messages only: never the request.
          const reason = body?.errors?.map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim()).join("; ") || `HTTP ${response.status}`;
          throw new Error(`Workers AI refused the request: ${reason}. Check the token's Workers AI permissions in ${FILE}.`);
        }
        vectors.push(...checkVectors(body.result, batch.length, "Workers AI REST (bge-m3)"));
      }
      return vectors;
    },
  };
}

/** The embedder for a script: --embedder test for the offline test embedder, bge-m3 (the default) otherwise. */
export function scriptEmbedder(choice: string | undefined): Embedder {
  if (choice === "test") return testEmbedder();
  if (choice !== undefined && choice !== "workers-ai") throw new Error("--embedder takes workers-ai (the default) or test.");
  const values = readEnvFile(FILE);
  const accountId = values.CLOUDFLARE_ACCOUNT_ID;
  const token = values.WORKERS_AI_API_TOKEN;
  if (!accountId || !/^[0-9a-f]{32}$/.test(accountId)) throw new Error(`CLOUDFLARE_ACCOUNT_ID in ${FILE} is missing or isn't a 32-character account ID.`);
  if (!token) throw new Error(`WORKERS_AI_API_TOKEN is missing from ${FILE}.`);
  return restEmbedder(accountId, token);
}
