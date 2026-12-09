import { env } from "cloudflare:workers";
import { type Auth, createAuth } from "./create-auth";

// The Worker's Better Auth instance. It is built on the first request, not at
// startup: Better Auth does some database work while it starts, and Workers
// don't allow I/O in global scope. After that, every request in this copy of
// the Worker reuses it. It keeps no per-request data in memory: users,
// sessions, keys and OAuth clients all live in D1.
let instance: Auth | undefined;

export function getAuth(): Auth {
  instance ??= createAuth({
    db: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
  });
  return instance;
}
