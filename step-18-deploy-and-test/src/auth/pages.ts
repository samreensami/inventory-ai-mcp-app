import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import { userStateFor } from "../state/client";
import type { Auth } from "./create-auth";
import { listMemberships } from "./memberships";
import pageSend from "./page-send.js?raw";

// The three small pages a person sees while connecting the server from Claude
// or ChatGPT. Better Auth redirects to them with a SIGNED query (`sig`); each
// page sends that query back as `oauth_query`, so Better Auth can carry on the
// OAuth flow it started and can tell if anyone tampered with it.
//
//   /sign-in         email and password (or create an account)
//   /select-company  only when the user belongs to more than one company
//   /consent         what the app is asking for, for which company: Allow or Deny
//
// And two more, outside the OAuth flow:
//   /accept-invitation  the link invite_member gives an admin to pass on (step 7)
//   /webhook-secrets    the signing secrets of the person's own webhooks (step 16)

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .8rem 0 .2rem; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; } .error { color: #b42318; min-height: 1.5em; }
  ul { padding-left: 1.2rem; } code { font-size: .85rem; word-break: break-all; }
  .host { font-size: 1.2rem; word-break: break-all; } .warn { border-left: 3px solid #b54708; padding-left: .7rem; }
`;

// The same filter Better Auth's browser client uses: keep only the parameters
// the server signed (listed in ba_param), plus the signature itself.
const SHARED_SCRIPT = `
  ${pageSend.replace("export async function", "async function")}
  // Every button waits while a request is on its way: a dropped one takes seconds to fail.
  async function call(path, body, onRetry) {
    const buttons = document.querySelectorAll("button");
    for (const b of buttons) b.disabled = true;
    try { return await send(path, body, onRetry); } finally { for (const b of buttons) b.disabled = false; }
  }
  const retrying = () => showError({ message: "The connection dropped. Trying again…" });
  function oauthQuery() {
    const params = new URLSearchParams(location.search);
    const signed = new Set(params.getAll("ba_param"));
    const out = new URLSearchParams();
    for (const [k, v] of params) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
    return out.toString();
  }
  async function post(path, body) {
    // Safe to send twice: signing in or allowing again just starts over, and a
    // second sign-up only says the account exists, so Sign in then works.
    const res = await call(path, { ...body, oauth_query: oauthQuery() }, retrying);
    const data = await res.json().catch(() => ({}));
    // The signed OAuth query lasts 10 minutes. After that Better Auth answers
    // 400 { error: "invalid_signature" } with no message, so say what to do.
    if (data.error === "invalid_signature") throw new Error("This sign-in link has expired (it lasts 10 minutes). Go back to Claude or ChatGPT and connect again.");
    if (!res.ok) throw new Error(data.message || data.error_description || "Something went wrong. Please try again.");
    if (data.url) { location.href = data.url; return; }
    throw new Error("The sign-in flow did not continue. Start again from Claude or ChatGPT.");
  }
  function showError(e) { document.getElementById("error").textContent = e.message; }
`;

/** Escapes text for HTML, because client IDs and names come from outside. */
function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string, script: string): Response {
  // A fresh nonce per response: only our own inline script may run, and no
  // other site may frame these pages (clickjacking the Allow button).
  const nonce = crypto.randomUUID();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>${STYLE}</style></head><body>${body}
<p id="error" class="error" role="alert"></p>
<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in to Stockroom",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">An AI app wants to connect to your company's sales data. Sign in, or create an account.</p>
<form id="form">
  <label for="name">Name <span class="muted">(only to create an account)</span></label>
  <input id="name" autocomplete="name" maxlength="100">
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Password <span class="muted">(at least 10 characters)</span></label>
  <input id="password" type="password" autocomplete="current-password" minlength="10" required>
  <button type="submit" id="signin">Sign in</button>
  <button type="button" id="signup">Create account</button>
</form>`,
    `
  const val = (id) => document.getElementById(id).value;
  document.getElementById("form").addEventListener("submit", (e) => {
    e.preventDefault();
    post("/sign-in/email", { email: val("email"), password: val("password") }).catch(showError);
  });
  document.getElementById("signup").addEventListener("click", () => {
    if (!document.getElementById("form").reportValidity()) return;
    const name = val("name").trim() || val("email");
    post("/sign-up/email", { name, email: val("email"), password: val("password") }).catch(showError);
  });`,
  );
}

export async function selectCompanyPage(auth: Auth, request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInPage();
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const options = companies
    .map(
      (c, i) =>
        `<label><input type="radio" name="org" value="${esc(c.id)}"${i === 0 ? " checked" : ""}> ${esc(c.name)}</label>`,
    )
    .join("");
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">You belong to more than one company. This connection will only see the company you choose.
To use another one, connect again.</p>
<form id="form">${options}<button type="submit">Continue</button></form>`,
    `
  document.getElementById("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const organizationId = document.querySelector('input[name="org"]:checked').value;
      const res = await call("/organization/set-active", { organizationId }, retrying);
      if (!res.ok) throw new Error("Could not choose that company. Please try again.");
      await post("/oauth2/continue", { postLogin: true });
    } catch (err) { showError(err); }
  });`,
  );
}

/**
 * The OAuth request this page was opened for, or null if it isn't one Better
 * Auth signed in the last few minutes. Only signed parameters are kept, so a
 * link with, say, a friendlier redirect_uri added to it can't change what the
 * person reads before they click Allow.
 */
async function signedQuery(auth: Auth, request: Request): Promise<URLSearchParams | null> {
  const all = new URL(request.url).searchParams;
  const signed = new Set(all.getAll("ba_param"));
  const query = new URLSearchParams();
  for (const [k, v] of all) if (k === "sig" || k === "ba_param" || signed.has(k)) query.append(k, v);
  const { secret } = await auth.$context;
  return (await verifyOAuthQueryParams(query.toString(), secret)) ? query : null;
}

/** What the app calls itself. Anyone can register any name, so it is only ever shown as a claim. */
async function clientName(auth: Auth, headers: Headers, clientId: string): Promise<string | undefined> {
  try {
    const client = await auth.api.getOAuthClientPublic({ headers, query: { client_id: clientId } });
    return client.client_name?.slice(0, 80);
  } catch {
    return undefined; // Unknown or disabled: Better Auth refuses the Allow click too.
  }
}

/** Where the access goes: the host of the redirect address, and whether it is an app on this computer. */
function destination(redirectUri: string | null): { host: string; local: boolean } | null {
  if (!redirectUri || !URL.canParse(redirectUri)) return null;
  const url = new URL(redirectUri);
  // A native app's own scheme (cursor://...) has no meaningful host: show the scheme.
  if (url.protocol !== "https:" && url.protocol !== "http:") return { host: url.protocol, local: true };
  return { host: url.host, local: ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) };
}

export async function consentPage(auth: Auth, request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInPage();
  const query = await signedQuery(auth, request);
  const clientId = query?.get("client_id");
  const goesTo = destination(query?.get("redirect_uri") ?? null);
  // Without a trustworthy destination there is nothing safe to click Allow on.
  if (!query || !clientId || !goesTo) {
    return page(
      "This link can't be used",
      `<h1>This link can't be used</h1><p>It has expired or was changed. Go back to Claude or ChatGPT and connect again.</p>`,
      "",
    );
  }
  const name = await clientName(auth, request.headers, clientId);
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);

  // Show WHICH company the connection is for, so nobody grants access to the wrong one.
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const company = companies.length === 1 ? companies[0] : companies.find((c) => c.id === activeId);

  const described: Record<string, string> = {
    "sales:read": "Read your company's sales data",
    "sales:write": "Record sales orders, start reports and set up event alerts for your company",
    "company:admin": "Manage your company's members and settings (admins only)",
    offline_access: "Stay connected without signing in again",
  };
  const list = scopes.map((s) => `<li>${esc(described[s] ?? s)}</li>`).join("");

  return page(
    "Allow access?",
    `<h1>Allow access?</h1>
<p>An app wants to use Stockroom as <strong>${esc(session.user.email)}</strong>
${company ? `for <strong>${esc(company.name)}</strong>` : ""}.</p>
<p>Access will be sent to:<br><strong class="host">${esc(goesTo.host)}</strong></p>
${goesTo.local ? `<p class="warn">This is an app on your own computer. Allow it only if you started connecting it yourself just now.</p>` : ""}
<p class="muted">The app calls itself “${esc(name ?? "no name given")}”. Stockroom hasn't checked that name, and anyone can choose any
name, so go by the address above. Its ID is <code>${esc(clientId)}</code>.</p>
<p>If you allow it, it can:</p><ul>${list || "<li>Use the server</li>"}</ul>
<button id="allow">Allow</button> <button id="deny">Deny</button>`,
    `
  document.getElementById("allow").addEventListener("click", () => post("/oauth2/consent", { accept: true }).catch(showError));
  document.getElementById("deny").addEventListener("click", () => post("/oauth2/consent", { accept: false }).catch(showError));`,
  );
}

/** A sign-in form for a page outside the OAuth flow: afterwards, the same page loads again. `title` and `note` are our own words. */
function signInHere(title: string, note: string, canSignUp: boolean): Response {
  return page(
    title,
    `<h1>${title}</h1>
<p class="muted">${note}</p>
<form id="form">
  ${canSignUp ? `<label for="name">Name <span class="muted">(only to create an account)</span></label>
  <input id="name" autocomplete="name" maxlength="100">` : ""}
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Password${canSignUp ? ' <span class="muted">(at least 10 characters)</span>' : ""}</label>
  <input id="password" type="password" autocomplete="current-password" minlength="10" required>
  <button type="submit">Sign in</button>
  ${canSignUp ? '<button type="button" id="signup">Create account</button>' : ""}
</form>`,
    `
  const val = (id) => document.getElementById(id).value;
  async function auth(path, body) {
    const res = await call(path, body, retrying);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Something went wrong. Please try again.");
    location.reload();
  }
  document.getElementById("form").addEventListener("submit", (e) => {
    e.preventDefault();
    auth("/sign-in/email", { email: val("email"), password: val("password") }).catch(showError);
  });
  document.getElementById("signup")?.addEventListener("click", () => {
    if (!document.getElementById("form").reportValidity()) return;
    auth("/sign-up/email", { name: val("name").trim() || val("email"), email: val("email"), password: val("password") }).catch(showError);
  });`,
  );
}

/**
 * Step 16: /webhook-secrets, where a person copies the signing secret of each
 * webhook they set up with subscribe_to_events. The tool only gives this
 * address: a secret in a tool result would stay in the chat's history, and
 * the model would read it. Here, only the signed-in person sees their own,
 * for companies they are still in.
 */
export async function webhookSecretsPage(auth: Auth, request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInHere("Sign in to see your webhook secrets", "Use the account you connected Claude or ChatGPT with.", false);
  const userId = session.user.id;
  const names = new Map((await auth.api.listOrganizations({ headers: request.headers })).map((c) => [c.id, c.name]));
  const sections: string[] = [];
  for (const { orgId, since } of await listMemberships(env.AUTH_DB, userId)) {
    const owner = { orgId, userId };
    const rows = await userStateFor(owner).webhookSecrets(owner, since);
    if (rows.length === 0) continue;
    const items = rows.map((r) => `<li>${esc(r.name)}<br><code>${esc(r.webhook_url)}</code><br>Signing secret: <code>${esc(r.webhook_secret)}</code></li>`);
    sections.push(`<h2>${esc((names.get(orgId) ?? "Your company").slice(0, 200))}</h2><ul>${items.join("")}</ul>`);
  }
  return page(
    "Your webhook secrets",
    `<h1>Your webhook secrets</h1>
<p>Signed in as <strong>${esc(session.user.email)}</strong>. Your receiving server uses a secret to check that a message really came from Stockroom.</p>
<p class="warn">Copy it straight into that server's settings. Don't paste it into a chat. To replace a secret, subscribe to the same events again.</p>
${sections.join("") || "<p>You have no webhooks.</p>"}`,
    "",
  );
}

/**
 * /accept-invitation?id=...: the link invite_member gives an admin to pass on
 * (the server sends no email). The person signs in here, sees which company
 * and role, and accepts or declines.
 *
 * The page decides nothing itself: Accept and Decline call Better Auth's own
 * endpoints, which check that the signed-in user's email IS the invited one
 * and is verified (requireEmailVerificationOnInvitation in create-auth.ts),
 * that the invitation is still open, and the request's origin.
 */
export async function acceptInvitationPage(auth: Auth, request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    return page("Invitation not found", `<h1>Invitation not found</h1><p>This link is incomplete. Ask your company admin for a new one.</p>`, "");
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    // Sign in (or create an account) here, then come back to this same page.
    return signInHere("Sign in to accept your invitation", "Use the email address the invitation was sent to.", true);
  }

  // Better Auth only shows an invitation to its recipient; anyone else gets an error.
  let invitation: { organizationName: string; role: string | null; email: string } | undefined;
  let problem = "";
  try {
    invitation = await auth.api.getInvitation({ query: { id }, headers: request.headers });
  } catch (error) {
    problem = error instanceof Error ? error.message : "";
  }
  if (!invitation) {
    const unverified = /verif/i.test(problem);
    return page(
      "Can't open this invitation",
      `<h1>Can't open this invitation</h1>
<p>You are signed in as <strong>${esc(session.user.email)}</strong>.</p>
<p>${
        unverified
          ? "Your email address isn't verified yet. This server sends no email, so ask Stockroom support to verify it, then open this link again."
          : "This invitation isn't for this email address, or it has expired or already been used. Sign in with the invited address, or ask your company admin for a new link."
      }</p>`,
      "",
    );
  }

  return page(
    "Join " + invitation.organizationName,
    `<h1>Join ${esc(invitation.organizationName)}?</h1>
<p>You were invited as <strong>${esc(invitation.role ?? "member")}</strong>, as ${esc(session.user.email)}.</p>
<button id="accept">Accept</button> <button id="decline">Decline</button>
<p id="done" class="muted"></p>`,
    `
  const invitationId = ${JSON.stringify(id)};
  async function answer(path, message) {
    try {
      // No retry: an answer that did arrive would then come back as an error.
      const res = await call("/organization/" + path, { invitationId });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Something went wrong. Please try again.");
      document.getElementById("accept").disabled = true;
      document.getElementById("decline").disabled = true;
      document.getElementById("done").textContent = message;
    } catch (err) { showError(err); }
  }
  document.getElementById("accept").addEventListener("click", () => answer("accept-invitation",
    "Done. To use this company from Claude or ChatGPT, disconnect and reconnect the Stockroom server, then pick it."));
  document.getElementById("decline").addEventListener("click", () => answer("reject-invitation", "Declined."));`,
  );
}
