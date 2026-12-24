import { logLine } from "../log";
import type { TenantContext } from "../tenant/context";
import { inSpan } from "../trace";
import type { Embedder } from "./embed";

// Step 17: the tools' way to call the embedder, so every call has a span and
// every failure a log line. Apart from embed.ts because Node scripts import
// that file, and spans exist only in the Worker.

/** Embeds the texts, or logs why it couldn't and throws. Logs how many texts, never what they say. */
export function embedForTool(embedder: Embedder, texts: string[], tenant: Pick<TenantContext, "orgId" | "requestId">): Promise<number[][]> {
  return inSpan("ai.embed", { "ai.model": embedder.model, "ai.texts": texts.length, "org.id": tenant.orgId, "request.id": tenant.requestId }, async () => {
    try {
      return await embedder.embed(texts);
    } catch (error) {
      logLine("error", "embedding_failed", { orgId: tenant.orgId, requestId: tenant.requestId, model: embedder.model, texts: texts.length }, error);
      throw error;
    }
  });
}
