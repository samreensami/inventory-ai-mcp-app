// Step 15: webhook URLs, checked by the server itself (instruction 4).
//
// A webhook makes OUR server send a request to an address a user typed. If
// that address were inside a private network (a router, a cloud metadata
// service, localhost), the server could be used to reach it: server-side
// request forgery (SSRF). So we don't rely on the platform to block internal
// addresses; every URL must pass all of these, when it is subscribed AND again
// right before each delivery (a DNS name can change what it points to):
//
//   * https only, on the default port, with no user name or password in it;
//   * a public DNS name: no IP literal in a private, local or reserved range,
//     no "localhost", no single-label or internal-only name (.local, .internal...);
//   * every address the name resolves to (A and AAAA) is public;
//   * no redirects followed: a 3xx answer is a failed delivery, so a public
//     URL can't bounce the request to a private one.
//
// Limit: the name is resolved by us, then again by fetch(), so a name that
// changes between the two lookups (DNS rebinding) is only caught at the next
// check. Cloudflare's own network also refuses private destinations.

export type WebhookCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** Looks up a name's A and AAAA addresses. Swapped for a fake in tests. */
export type Resolver = (hostname: string) => Promise<string[]>;

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".home.arpa", ".test", ".invalid", ".example"];

/** Parses dotted IPv4 into four numbers, or null if it isn't one. */
function ipv4Parts(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

function privateIpv4([a, b]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a! >= 224 || // this network, private, loopback, multicast and reserved
    (a === 100 && b! >= 64 && b! <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, including cloud metadata (169.254.169.254)
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // IETF protocol assignments and TEST-NET-1 (192.0.0/24, 192.0.2/24)
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || (a === 203 && b === 0) // TEST-NET-2 and -3
  );
}

/** True for any address a webhook must never reach. Unknown shapes count as private. */
export function isPrivateAddress(address: string): boolean {
  const text = address.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = ipv4Parts(text);
  if (v4) return privateIpv4(v4);
  if (!text.includes(":")) return true; // not an IP at all: refuse rather than guess
  // IPv4 inside IPv6 (::ffff:10.0.0.1, ::10.0.0.1): judge the IPv4 part.
  const embedded = /(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (embedded) {
    const parts = ipv4Parts(embedded[1]!);
    return parts ? privateIpv4(parts) : true;
  }
  if (text === "::" || text === "::1") return true;
  if (/^::ffff:/.test(text)) return true; // mapped address in hex form
  const first = parseInt(text.split(":")[0] || "0", 16);
  if (Number.isNaN(first)) return true;
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    (first === 0x2001 && parseInt(text.split(":")[1] || "0", 16) === 0x0db8) || // documentation 2001:db8::/32
    first === 0x0064 || // NAT64 64:ff9b::/96 can reach IPv4 private ranges
    first === 0 // other reserved ::/8 forms
  );
}

/** Asks Cloudflare's DNS-over-HTTPS service for the name's addresses. */
export const resolveWithDoh: Resolver = async (hostname) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"] as const) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Answer?: { type: number; data: string }[] };
    for (const answer of body.Answer ?? []) {
      if (answer.type === 1 || answer.type === 28) addresses.push(answer.data);
    }
  }
  return addresses;
};

/** Checks a webhook URL. `resolve` is the DNS lookup (a fake in tests). */
export async function checkWebhookUrl(raw: string, resolve: Resolver = resolveWithDoh): Promise<WebhookCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "That isn't a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "Webhook URLs must start with https://." };
  if (url.username || url.password) return { ok: false, reason: "A webhook URL can't contain a user name or password." };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "Webhook URLs must use the standard https port (443)." };
  if (raw.length > 2000) return { ok: false, reason: "That webhook URL is too long (2,000 characters at most)." };

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const isIpLiteral = ipv4Parts(host) !== null || host.startsWith("[");
  if (isIpLiteral) {
    return isPrivateAddress(host)
      ? { ok: false, reason: "That address is private or local; a webhook must be on the public internet." }
      : { ok: false, reason: "Use a DNS name, not an IP address, for a webhook." };
  }
  if (host === "localhost" || !host.includes(".") || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "That host name is local or internal; a webhook must be on the public internet." };
  }

  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { ok: false, reason: "The webhook's host name could not be looked up. Check it, or try again later." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The webhook's host name has no addresses." };
  if (addresses.some(isPrivateAddress)) {
    return { ok: false, reason: "The webhook's host name points to a private or local address." };
  }
  return { ok: true, url };
}

// Signing (Standard Webhooks, https://www.standardwebhooks.com): the receiver
// recomputes the HMAC to know the POST came from us and wasn't changed, and
// checks the timestamp to refuse an old one sent again.

const SECRET_PREFIX = "whsec_";
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** The reason when mayStillSend() said no: nothing was sent. */
export const NO_LONGER_ALLOWED = "no longer allowed";

/** A new random signing secret (32 bytes) for one subscribe call. */
export function newWebhookSecret(): string {
  return SECRET_PREFIX + toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

/** The webhook-signature header: "v1," + base64(HMAC-SHA256(secret, "id.timestamp.body")). */
export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const keyBytes = Uint8Array.from(atob(secret.slice(SECRET_PREFIX.length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${toBase64(new Uint8Array(mac))}`;
}

/**
 * Delivers one event to a webhook: re-checks the URL, signs and POSTs the JSON, and
 * follows no redirect. `mayStillSend` is asked last, right before the POST:
 * the DNS check above it can take seconds, and rights can end in between. Returns whether the receiver accepted it (2xx). Never
 * throws; the caller logs the outcome without the URL or the payload.
 */
export async function deliverWebhook(
  rawUrl: string,
  secret: string,
  body: unknown,
  eventId: string,
  resolve: Resolver = resolveWithDoh,
  mayStillSend: () => Promise<boolean> = async () => true,
): Promise<{ delivered: boolean; reason?: string }> {
  const check = await checkWebhookUrl(rawUrl, resolve);
  if (!check.ok) return { delivered: false, reason: check.reason };
  try {
    // Sign exactly the text that is sent.
    const text = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await signWebhook(secret, eventId, timestamp, text);
    if (!(await mayStillSend())) return { delivered: false, reason: NO_LONGER_ALLOWED };
    const response = await fetch(check.url, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", "webhook-id": eventId, "webhook-timestamp": String(timestamp), "webhook-signature": signature },
      body: text,
      signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 300 && response.status < 400) return { delivered: false, reason: "redirect not followed" };
    return response.ok ? { delivered: true } : { delivered: false, reason: `receiver answered ${response.status}` };
  } catch {
    return { delivered: false, reason: "receiver did not answer" };
  }
}
