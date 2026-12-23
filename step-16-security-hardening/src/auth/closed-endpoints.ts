// Step 16, instruction 6: Better Auth's organization plugin publishes about 35
// endpoints under /api/auth/organization/. Several change who is in a
// company, with none of what our tools add: no scope, no confirmation, no
// write limit, no audit record. Our pages use three, so only those are open.
//
// This is a list of what IS allowed, so an endpoint that a later version of
// the plugin adds starts closed. Our own code still calls the plugin directly
// (auth.api), which doesn't pass through here.
const OPEN = new Set([
  "set-active", // /select-company
  "accept-invitation", // /accept-invitation
  "reject-invitation",
]);

/** True for an organization endpoint that our pages don't use. */
export function isClosedAuthPath(pathname: string): boolean {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Not valid percent-encoding: judge it as it is.
  }
  // Ignore case, encoding and doubled slashes: "almost the same path" is refused too.
  const [api, auth, area, ...rest] = path.toLowerCase().split("/").filter(Boolean);
  if (api !== "api" || auth !== "auth" || area !== "organization") return false;
  return rest.length !== 1 || !OPEN.has(rest[0]!);
}
