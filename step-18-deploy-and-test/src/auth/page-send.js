// Runs in the person's browser: pages.ts puts this file's text into each
// sign-in page's script (so: plain JavaScript, no imports). A file of its own
// so test/page-send.test.ts can run the real thing.
//
// A page left open for a while can lose its HTTP/3 connection. The browser
// only notices when the next request fails ("Failed to fetch"), and it doesn't
// repeat a POST by itself. So we do, once.

/**
 * Sends JSON to one of Better Auth's endpoints and gives back its answer,
 * whatever the status: only a request that got NO answer is sent again.
 *
 * Pass onRetry only where doing the thing twice is harmless, because the first
 * request may have arrived and only its answer got lost.
 */
export async function send(path, body, onRetry) {
  const request = () =>
    fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  try {
    return await request();
  } catch {
    if (!onRetry) throw new Error("The connection dropped. Reload this page to see whether your answer was saved.");
  }
  onRetry();
  try {
    return await request();
  } catch {
    throw new Error("Couldn't reach Stockroom. Check your internet connection, then press the button again.");
  }
}
