import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { send } from "../src/auth/page-send.js";

// Step 18: "Failed to fetch" on the sign-in pages. A page left open can lose
// its HTTP/3 connection, and the browser doesn't repeat a POST by itself.

const dropped = () => Promise.reject(new TypeError("Failed to fetch"));
const answers = (...results: (() => Promise<Response>)[]) => {
  const fake = vi.fn(() => results.shift()!());
  vi.stubGlobal("fetch", fake);
  return fake;
};
const ok = () => Promise.resolve(Response.json({ url: "/next" }));

afterEach(() => vi.unstubAllGlobals());

describe("sending from a sign-in page", () => {
  it("sends the same request once more when the connection drops, and says so", async () => {
    const fetch = answers(dropped, ok);
    const onRetry = vi.fn();
    const response = await send("/sign-in/email", { email: "a@example.com" }, onRetry);
    expect(await response.json()).toEqual({ url: "/next" });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
    expect(fetch.mock.calls[0]).toEqual(["/api/auth/sign-in/email", expect.objectContaining({ method: "POST", body: '{"email":"a@example.com"}' })]);
  });

  it("stops after the second try, with a message a person can act on", async () => {
    const fetch = answers(dropped, dropped, ok);
    await expect(send("/sign-in/email", {}, () => {})).rejects.toThrow("press the button again");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never repeats a request the server answered, even with an error", async () => {
    for (const status of [401, 429, 500]) {
      const fetch = answers(() => Promise.resolve(new Response(null, { status })), ok);
      expect((await send("/sign-in/email", {}, () => {})).status).toBe(status);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("doesn't repeat what isn't safe to do twice", async () => {
    const fetch = answers(dropped, ok);
    await expect(send("/organization/accept-invitation", {})).rejects.toThrow("Reload this page");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("is in the page people get, as a script a browser can run", async () => {
    const html = await (await exports.default.fetch("http://localhost:8787/sign-in")).text();
    expect(html).toContain("async function send(path, body, onRetry)");
    expect(html).not.toMatch(/\bexport\b/);
    // Nothing on the page calls fetch except send().
    expect(html.match(/fetch\(/g)).toHaveLength(1);
  });
});
