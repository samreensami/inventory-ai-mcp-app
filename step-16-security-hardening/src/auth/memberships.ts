// Membership lookups straight from Better Auth's `member` table in D1.
//
// They run on every /mcp request, so a user removed from a company, or
// demoted from admin, loses that access on their very next call, not when
// their token expires.

export type Role = "admin" | "member";

export interface Membership {
  orgId: string;
  role: Role;
  /** When this membership began, in milliseconds. */
  since: number;
}

/**
 * Better Auth's organization plugin also has an "owner" role. We only create
 * "admin" and "member", but treat an owner as an admin rather than lock them out.
 * Anything unknown becomes "member": the least privilege, never more.
 */
function toRole(raw: string): Role {
  const roles = raw.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

export async function listMemberships(db: D1Database, userId: string): Promise<Membership[]> {
  const { results } = await db
    .prepare('SELECT "organizationId" AS orgId, "role", "createdAt" AS createdAt FROM "member" WHERE "userId" = ?')
    .bind(userId)
    .all<{ orgId: string; role: string; createdAt: string | number }>();
  return results.map((r) => ({ orgId: r.orgId, role: toRole(r.role), since: new Date(r.createdAt).getTime() }));
}

/** The user's current role in one company, or null if they are not a member. */
export async function findRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

/** Everyone in ONE company. The company always comes from the verified token. */
export async function listCompanyMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      'SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS createdAt ' +
        'FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ? ORDER BY m."createdAt" LIMIT 200',
    )
    .bind(orgId)
    .all<{ userId: string; name: string; email: string; role: string; createdAt: string | number }>();
  return results.map((r) => ({
    userId: r.userId,
    // People choose their own name at sign-up, and nothing there limits its length.
    name: r.name.slice(0, 200),
    email: r.email,
    role: toRole(r.role),
    joinedAt: new Date(r.createdAt).toISOString(),
  }));
}
