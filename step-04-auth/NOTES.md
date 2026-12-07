https://learn-mcp-step-04.techbitz-ai-solutions.workers.dev/mcp

# Step 04 notes: Auth with Better Auth and D1

Worker name: `learn-mcp-step-04` (deployed beside steps 1 to 3, which stay live). Auth data lives in the D1 database `learn-mcp-step-04-auth`; notes live in the KV namespace `learn-mcp-step-04-notes`.

## How clients signed in

| Client | Result | Evidence |
|---|---|---|
| claude.ai / Claude Desktop | Signed in with a Client ID Metadata Document (CIMD): Claude's client ID is `https://claude.ai/oauth/mcp-oauth-client-metadata`, which the server fetched instead of using Dynamic Client Registration. Saved a call note for Karachi Foods, listed my notes, and listed my company members as admin. | `claude.png` |
| ChatGPT (free plan) | Added with **Plugins → Add → Add custom MCP server** with OAuth, and signed in with the same account. ChatGPT's client ID is `https://chatgpt.com/oauth/client.json`, also a Client ID Metadata Document. It listed the Karachi Foods note I created from Claude (same user and company, so the same notes) and saved a Lahore Mart note. | `chatgpt.png` |

## Security review (instruction 8)

Checked token validation, issuer and audience, redirect URIs, secret handling, CORS, and the CIMD fetcher. Each check has a test in `test/security.test.ts`.

| Area | What I found | Change |
|---|---|---|
| Token validation | Signature, issuer, audience (`/mcp` URL), expiry and scope were already checked by `requireMcpAuth`. A token without `exp` was accepted by our claims schema. | `exp` is now required in `claimsSchema` (`src/auth/identity.ts`). Tests: wrong issuer, expired, tampered payload, `alg: none`, missing `exp`. |
| Redirect URIs | Better Auth only redirects to a URI the client registered. | None. Tests: matching URI goes on to sign-in; foreign, path-traversal and look-alike-host URIs never get a redirect. |
| Secret handling | `.dev.vars` is git-ignored, nothing secret is in git history, `BETTER_AUTH_SECRET` is set with `wrangler secret put`, and the JWT signing keys are stored encrypted in D1. But the server would start with a missing or placeholder secret. | `createAuth` now refuses a missing, placeholder or shorter-than-32-character secret. Tests for each, plus a test that the keys in D1 are encrypted. |
| CORS | `/mcp` sent `Access-Control-Allow-Origin: *`. Foreign browser Origins were already refused with 403 (DNS-rebinding protection), and Better Auth already refuses a cross-origin sign-in. | CORS turned off on `/mcp` (`corsOptions: false`): Claude and ChatGPT call it from their servers, not from a web page. Tests for all three. |
| CIMD fetcher | `fetchMetadataWithoutRedirects` uses `redirect: "manual"`, so a 301/302/303/307/308 comes back unfollowed and the plugin refuses it, while a 304 passes through for revalidation. | None. Tests: each 3xx is returned as is (even when the caller asks to follow), a 304 with `If-None-Match` passes through, and end to end a CIMD client whose document URL redirects never reaches sign-in. |

Redeployed after the fixes; a signed-in call from Claude still worked afterwards.

## Project defence

https://youtu.be/_hWZMKHC2j4

## Reflection

Learned: I can connect and test a custom MCP connector on the free ChatGPT plan (Plugins → Add custom MCP server).

Hard: Nothing was really hard, but a lot was new for me to learn.

Next on my own: Learn email verification and SSO, and test the member role.
