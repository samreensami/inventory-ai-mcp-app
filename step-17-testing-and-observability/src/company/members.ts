import { env } from "cloudflare:workers";
import { getAuth } from "../auth/auth";
import { type Role, listMemberships } from "../auth/memberships";
import type { TenantContext } from "../tenant/context";

// A company's life (book lesson 18.14): the companies a person belongs to,
// inviting someone, removing someone. All in Better Auth's tables in D1,
// written through Better Auth's own database adapter.
//
// Why not Better Auth's organization endpoints (inviteMember, removeMember)?
// They expect a signed-in BROWSER session; a tool call carries the
// connector's OAuth token instead. So the tools check the caller's admin role
// themselves (from the tenant context, fresh on every request) and these
// functions only ever touch the context's own company.

/** A problem the caller can fix; its message is safe to show the model. */
export class MemberError extends Error {}

/** How long an invitation stays open. */
const INVITATION_DAYS = 7;

async function adapter() {
  return (await getAuth().$context).adapter;
}

export interface MyCompany {
  name: string;
  role: Role;
  /** True for the company this connection speaks for. */
  current: boolean;
}

/** Every company the CALLER belongs to. Only their own memberships, never anyone else's. */
export async function listMyCompanies(ctx: Pick<TenantContext, "userId" | "orgId">): Promise<MyCompany[]> {
  const memberships = await listMemberships(env.AUTH_DB, ctx.userId);
  const db = await adapter();
  const companies = await Promise.all(
    memberships.map(async (m) => {
      const org = await db.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: m.orgId }] });
      return { name: org?.name.slice(0, 200) ?? "(unnamed company)", role: m.role, current: m.orgId === ctx.orgId };
    }),
  );
  return companies.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
}

export interface Invitation {
  id: string;
  email: string;
  role: Role;
  expiresAt: string;
  /** True if an open invitation already existed and was returned instead of a new one. */
  existing: boolean;
}

/** Throws if `email` already belongs to the CALLER's company. (Looked up only inside it.) */
export async function checkInvitable(ctx: Pick<TenantContext, "orgId">, email: string): Promise<void> {
  const db = await adapter();
  const address = email.trim().toLowerCase();
  const user = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: address }] });
  if (!user) return;
  const member = await db.findOne({
    model: "member",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "userId", value: user.id },
    ],
  });
  if (member) throw new MemberError(`${address} is already a member of your company.`);
}

/**
 * Invites `email` into the CALLER's company. The server sends no email: the
 * admin passes the link on, and only a signed-in user whose VERIFIED email is
 * this one can accept it (Better Auth checks both; see create-auth.ts).
 */
export async function inviteMember(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  email: string,
  role: Role,
): Promise<Invitation> {
  const db = await adapter();
  const address = email.trim().toLowerCase();

  await checkInvitable(ctx, address);

  // An open invitation for the same address: return it rather than stack up copies.
  const open = await db.findMany<{ id: string; role: string | null; expiresAt: Date; status: string }>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });
  const stillOpen = open.find((i) => new Date(i.expiresAt) > new Date());
  if (stillOpen && stillOpen.role === role) {
    return { id: stillOpen.id, email: address, role, expiresAt: new Date(stillOpen.expiresAt).toISOString(), existing: true };
  }
  // A different role than before: cancel the old one, so only one link works.
  for (const old of open) {
    await db.update({ model: "invitation", where: [{ field: "id", value: old.id }], update: { status: "canceled" } });
  }

  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const created = await db.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: address,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: ctx.userId,
    },
  });
  return { id: created.id, email: address, role, expiresAt: expiresAt.toISOString(), existing: false };
}

/** The member of the CALLER's company that remove_member may remove, or a MemberError that says why not. Changes nothing. */
export async function findRemovable(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  email: string,
): Promise<{ memberId: string; email: string; role: Role; userId: string }> {
  const db = await adapter();
  const address = email.trim().toLowerCase();
  // The same answer whether the person doesn't exist at all or belongs only to
  // another company: this tool must not tell you who uses the server elsewhere.
  const notHere = new MemberError(`No member of your company has the email ${address}.`);

  const user = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: address }] });
  if (!user) throw notHere;
  if (user.id === ctx.userId) {
    throw new MemberError("You can't remove yourself. Ask another admin of your company to do it, so the company always keeps an admin.");
  }
  const member = await db.findOne<{ id: string; role: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "userId", value: user.id },
    ],
  });
  if (!member) throw notHere;
  const roles = member.role.split(",").map((r) => r.trim());
  return { memberId: member.id, email: address, role: roles.includes("admin") || roles.includes("owner") ? "admin" : "member", userId: user.id };
}

/**
 * Removes the member with `email` from the CALLER's company. Their next call
 * is refused, because /mcp checks membership on every request.
 */
export async function removeMember(ctx: Pick<TenantContext, "orgId" | "userId">, email: string): Promise<{ email: string; role: Role; userId: string }> {
  const db = await adapter();
  const member = await findRemovable(ctx, email);

  // Delete by the row's own ID AND the company, so this can only ever remove
  // a membership of the caller's company.
  await db.delete({
    model: "member",
    where: [
      { field: "id", value: member.memberId },
      { field: "organizationId", value: ctx.orgId },
    ],
  });
  return { email: member.email, role: member.role, userId: member.userId };
}
