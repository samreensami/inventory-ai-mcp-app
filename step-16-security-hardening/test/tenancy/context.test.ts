import { describe, expect, it } from "vitest";
import { MissingTenantError, hasScope, requireTenant, toAuthInfo } from "../../src/tenant/context";
import { type TestUser, addMember, callTool, createUser, postMcp, postTool, removeMember, tokenFor } from "../helpers";
import { seedFixture } from "../sales-fixture";

// The tenant context (TENANCY.md section 4): resolved once per request from
// the verified token plus a fresh membership check, never from tool input.
// Every attempt to get around it here must FAIL.

const COMPANY_ARGUMENT_NAMES = ["org_id", "orgId", "organization_id", "organizationId", "company", "company_id", "companyId", "tenant", "tenant_id", "user_id", "userId"];

/** Valid arguments for every tool, so the ONLY thing wrong in each call below is the extra company argument. */
const VALID_ARGS: Record<string, Record<string, unknown>> = {
  describe_schema: {},
  answer_business_question: { question: "top_customers" },
  compare_designs: { comparison: "customer_count" },
  list_orders: {},
  get_sales_summary: { group_by: "month" },
  create_order: { customer: "Alpha Traders", items: [{ product: "Rice 5kg", quantity: 1 }] },
  list_company_members: {},
  list_my_companies: {},
  get_company_settings: {},
  update_company_settings: { currency: "USD" },
  invite_member: { email: "someone@example.com" },
  remove_member: { email: "nobody@example.com" },
  search_sales_policy: { question: "Can a new customer get a discount?" },
  find_products: { query: "cooking oil for frying" },
  // Step 9: opens the order form.
  prepare_order: {},
  add_policy_document: { document_id: "discounts", text: "# Discounts\n1. Up to 10% off." },
  // Step 10: the company playbook.
  update_company_playbook: { signoff_steps: ["The sales manager approves orders over the threshold."] },
  // Step 11: the draft order, in the caller's own UserState object.
  add_to_draft: { items: [{ product: "Rice 5kg", quantity: 1 }] },
  view_draft: {},
  clear_draft: {},
  submit_draft: {},
  // Step 12: background order imports.
  bulk_import_orders: { csv: "order_date,customer,product,quantity\n2026-05-01,Alpha Traders,Rice 5kg,1" },
  get_import_status: {},
  // Step 13: sales reports (the Workflow).
  start_sales_report: { year: 2026 },
  get_report_status: {},
  approve_report: { run_id: "00000000-0000-4000-8000-000000000000" },
  // Step 14: the report as a task.
  generate_sales_report: { from_month: "2026-01", to_month: "2026-03" },
  // Step 15: events.
  subscribe_to_events: { events: ["order.created"] },
  unsubscribe_from_events: {},
  list_recent_events: {},
};

/**
 * True only if the call was refused BECAUSE of the extra argument: the strict
 * input schema's own error. A refusal for any other reason (say, a customer
 * that isn't found) would hide a tool that silently accepted the company.
 */
function refusedForKey(body: { result?: { isError?: boolean; content?: { text: string }[] } }, key: string): boolean {
  return body.result?.isError === true && (body.result.content?.[0]?.text ?? "").includes(`Unrecognized key: "${key}"`);
}

describe("the tenant context reaches every handler", () => {
  it("requireTenant reads the context that index.ts attached", () => {
    const tenant = { orgId: "org1", userId: "u1", role: "member" as const, tier: "shared" as const, databaseBinding: "HYPERDRIVE", requestId: crypto.randomUUID(), scopes: ["sales:read"] };
    const authInfo = toAuthInfo("token", "client", "http://localhost:8787/mcp", undefined, tenant);
    expect(requireTenant({ http: { authInfo } })).toEqual(tenant);
    expect(hasScope(tenant, "sales:read")).toBe(true);
    expect(hasScope(tenant, "sales:write")).toBe(false);
  });

  it("requireTenant fails closed with no context, or a malformed one", () => {
    expect(() => requireTenant({})).toThrow(MissingTenantError);
    const bad = toAuthInfo("t", "c", "http://localhost:8787/mcp", undefined, {
      orgId: "org1", userId: "u1", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE", requestId: crypto.randomUUID(), scopes: [],
    });
    // A tier the server doesn't know, or a company that is empty, is refused.
    expect(() => requireTenant({ http: { authInfo: { ...bad, extra: { tenant: { ...bad.extra!.tenant as object, tier: "platinum" } } } } })).toThrow(MissingTenantError);
    expect(() => requireTenant({ http: { authInfo: { ...bad, extra: { tenant: { ...bad.extra!.tenant as object, orgId: "" } } } } })).toThrow(MissingTenantError);
  });

});

describe("no tool accepts a company or user ID", () => {
  it("no tool's input schema has a company or user field, and none accepts extra fields", async () => {
    const owner = await createUser("Schema checker");
    const response = await postMcp(await tokenFor(owner), "tools/list");
    const body = (await response.json()) as {
      result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }[] };
    };
    const forbidden = new Set(COMPANY_ARGUMENT_NAMES.map((n) => n.toLowerCase().replaceAll("_", "")));
    expect(body.result.tools.length).toBeGreaterThan(0);
    for (const tool of body.result.tools) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(forbidden.has(field.toLowerCase().replaceAll("_", "")), `${tool.name} takes "${field}"`).toBe(false);
      }
      expect(tool.inputSchema.additionalProperties, `${tool.name} accepts extra fields`).toBe(false);
    }
    // Every tool we register has valid arguments listed above, so a new tool must be added here too.
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(Object.keys(VALID_ARGS).sort());
  });

  describe("a tool argument that names another company is refused", () => {
    let me: TestUser;
    let other: TestUser;

    it("sets up two companies, the other with sales data", async () => {
      me = await createUser("Me");
      other = await createUser("Other company");
      await seedFixture(other.orgId);
    });

    for (const [tool, args] of Object.entries(VALID_ARGS)) {
      it(`${tool}: refused with org_id, user_id or company naming the other company`, async () => {
        const token = await tokenFor(me);
        for (const name of ["org_id", "orgId", "company", "user_id"]) {
          const value = name.startsWith("user") ? other.userId : other.orgId;
          const body = await callTool(token, tool, { ...args, [name]: value });
          expect(refusedForKey(body, name), `${tool} didn't refuse ${name}: ${JSON.stringify(body).slice(0, 300)}`).toBe(true);
          // And nothing of the other company's comes back in the refusal.
          const text = JSON.stringify(body);
          for (const marker of ["Alpha Traders", "Rice 5kg", "F-1"]) expect(text).not.toContain(marker);
        }
      });
    }
  });
});

describe("membership and role are checked on every request", () => {
  it("a removed member's still-valid token is refused on the very next call", async () => {
    const owner = await createUser("Owner");
    const leaver = await createUser("Leaver");
    await addMember(leaver, owner.orgId, "member");
    const token = await tokenFor(leaver, { orgId: owner.orgId });
    expect((await callTool(token, "list_orders")).result?.isError).toBeFalsy();

    await removeMember(leaver, owner.orgId);
    for (const tool of ["list_orders", "describe_schema", "create_order"]) {
      const response = await postTool(token, tool, VALID_ARGS[tool]);
      expect(response.status, tool).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("membership revoked");
    }
  });

  it("a demoted admin calling an admin tool is refused (403) on the next call, with the same token", async () => {
    const owner = await createUser("Owner");
    const admin = await createUser("Soon a member");
    await addMember(admin, owner.orgId, "admin");
    const token = await tokenFor(admin, { orgId: owner.orgId });
    expect((await callTool(token, "list_company_members")).result?.isError).toBeFalsy();

    // Demote: Better Auth stores one row per membership, so replace it.
    await removeMember(admin, owner.orgId);
    await addMember(admin, owner.orgId, "member");

    const body = await callTool(token, "list_company_members");
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("Forbidden (403)");
    // Still a member, so member tools keep working: the role limits WHAT they do, not WHICH company.
    expect((await callTool(token, "list_orders")).result?.isError).toBeFalsy();
  });

  it("a token for a company the user never joined is refused before any tool runs", async () => {
    const me = await createUser("Me");
    const other = await createUser("Other");
    expect((await postTool(await tokenFor(me, { orgId: other.orgId }), "list_orders")).status).toBe(401);
  });
});
