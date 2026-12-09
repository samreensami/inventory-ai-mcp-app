import type { Auth } from "./create-auth";

// The three small pages a person sees while connecting the server from Claude
// or ChatGPT. Better Auth redirects to them with a SIGNED query (`sig`); each
// page sends that query back as `oauth_query`, so Better Auth can carry on the
// OAuth flow it started and can tell if anyone tampered with it.
//
//   /sign-in         email and password (or create an account)
//   /select-company  only when the user belongs to more than one company
//   /consent         what the app is asking for, for which company: Allow or Deny

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .8rem 0 .2rem; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: .9rem; } .error { color: #b42318; min-height: 1.5em; }
  ul { padding-left: 1.2rem; } code { font-size: .85rem; word-break: break-all; }
`;

// The same filter Better Auth's browser client uses: keep only the parameters
// the server signed (listed in ba_param), plus the signature itself.
const SHARED_SCRIPT = `
  function oauthQuery() {
    const params = new URLSearchParams(location.search);
    const signed = new Set(params.getAll("ba_param"));
    const out = new URLSearchParams();
    for (const [k, v] of params) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
    return out.toString();
  }
  async function post(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery() }),
    });
    const data = await res.json().catch(() => ({}));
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
      const res = await fetch("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId }),
      });
      if (!res.ok) throw new Error("Could not choose that company. Please try again.");
      await post("/oauth2/continue", { postLogin: true });
    } catch (err) { showError(err); }
  });`,
  );
}

export async function consentPage(auth: Auth, request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInPage();
  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id") ?? "an unknown app";
  const scopes = (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean);

  // Show WHICH company the connection is for, so nobody grants access to the wrong one.
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const company = companies.length === 1 ? companies[0] : companies.find((c) => c.id === activeId);

  const described: Record<string, string> = {
    "sales:read": "Read your company's sales data",
    "sales:write": "Record new sales orders for your company",
    "company:admin": "See your company's members (admins only)",
    offline_access: "Stay connected without signing in again",
  };
  const list = scopes.map((s) => `<li>${esc(described[s] ?? s)}</li>`).join("");

  return page(
    "Allow access?",
    `<h1>Allow access?</h1>
<p><code>${esc(clientId)}</code> wants to use Stockroom as <strong>${esc(session.user.email)}</strong>
${company ? `for <strong>${esc(company.name)}</strong>` : ""}.</p>
<p>It is asking to:</p><ul>${list || "<li>Use the server</li>"}</ul>
<button id="allow">Allow</button> <button id="deny">Deny</button>`,
    `
  document.getElementById("allow").addEventListener("click", () => post("/oauth2/consent", { accept: true }).catch(showError));
  document.getElementById("deny").addEventListener("click", () => post("/oauth2/consent", { accept: false }).catch(showError));`,
  );
}
