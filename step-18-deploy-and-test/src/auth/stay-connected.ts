import type { Auth } from "./create-auth";

// Step 18: ChatGPT had to be reconnected every hour.
//
// An access token lasts an hour. To get a new one without signing in again, an
// app needs a refresh token, and Better Auth gives one only for the
// "offline_access" scope. Claude asks for it. ChatGPT asks only for the scope
// our 401 names, and the MCP spec says a 401 should not name offline_access.
//
// So the sign-in server adds it to the request, which the spec leaves up to it
// ("the AS retains discretion"). The person still decides: the consent page
// lists it as "Stay connected without signing in again".

const OFFLINE_ACCESS = "offline_access";

/** The same sign-in request asking for offline_access too, or null if there is nothing to add. */
export function withStayConnected(request: Request): Request | null {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.pathname !== "/api/auth/oauth2/authorize") return null;
  // No scope means the app's default scopes, which already include it.
  const scopes = url.searchParams.get("scope")?.split(" ").filter(Boolean) ?? [];
  if (scopes.length === 0 || scopes.includes(OFFLINE_ACCESS)) return null;
  url.searchParams.set("scope", [...scopes, OFFLINE_ACCESS].join(" "));
  return new Request(url, request);
}

/** Better Auth's answer to a request, with offline_access added to a sign-in that didn't ask for it. */
export async function handleAuth(auth: Auth, request: Request): Promise<Response> {
  const asked = withStayConnected(request);
  if (!asked) return auth.handler(request);
  const response = await auth.handler(asked);
  // An app that is allowed fewer scopes may not have this one. It gets
  // exactly what it asked for, as before.
  const refused = response.headers.get("location")?.includes("error=invalid_scope");
  return refused ? auth.handler(request) : response;
}
