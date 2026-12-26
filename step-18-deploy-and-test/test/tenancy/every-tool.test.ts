import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ownerOf, userStateFor } from "../../src/state/client";
import { type TestUser, type ToolBody, addMember, callConfirmed, callTool, createUser, postMcp, tokenFor } from "../helpers";
import { ownerSql } from "../owner-db";
import { seedFixture } from "../sales-fixture";

// Step 17, integration group 8: the isolation checklist. Every tool on the
// server must have a case here in which one company (the attacker) aims it at
// another (the victim). A tool added without one fails the first test, so
// nobody has to remember. cross-tenant.test.ts goes deeper on the older tools.

interface Victim {
  user: TestUser;
  token: string;
  importId: string;
  runId: string;
  eventCursor: string;
}
type Case = (victim: Victim) => Record<string, unknown>;

/** Names only the victim has. None may come back to the attacker, except where the attacker typed it. */
const SECRET = { customer: "Zephyr Traders", product: "Zephyr Saffron", policy: "zephyr rule", step: "Zephyr sign-off" };
const none: Case = () => ({});

const CASES: Record<string, Case> = {
  describe_schema: none,
  answer_business_question: () => ({ question: "top_customers" }),
  compare_designs: () => ({ comparison: "revenue_by_customer" }),
  list_orders: () => ({ customer: SECRET.customer }),
  get_sales_summary: () => ({ group_by: "customer" }),
  prepare_order: () => ({ customer: SECRET.customer, items: [{ product: SECRET.product, quantity: 1 }] }),
  create_order: () => ({ customer: SECRET.customer, order_date: "2026-05-01", items: [{ product: SECRET.product, quantity: 1 }] }),
  add_to_draft: () => ({ customer: SECRET.customer, items: [{ product: SECRET.product, quantity: 1 }] }),
  view_draft: none,
  submit_draft: none,
  clear_draft: none,
  list_my_companies: none,
  list_company_members: none,
  invite_member: (v) => ({ email: v.user.email, role: "admin" }),
  remove_member: (v) => ({ email: v.user.email }),
  get_company_settings: none,
  update_company_settings: () => ({ currency: "USD" }),
  update_company_playbook: () => ({ signoff_steps: ["Attacker's own step"] }),
  search_sales_policy: () => ({ question: "What does the zephyr discount rule say?" }),
  find_products: () => ({ query: "saffron from zephyr" }),
  add_policy_document: () => ({ document_id: "discounts", text: "# Discounts\n\n1. The attacker's own rule.\n" }),
  bulk_import_orders: () => ({ csv: `order_date,customer,product,quantity\n2026-05-01,${SECRET.customer},${SECRET.product},1` }),
  get_import_status: (v) => ({ import_id: v.importId }),
  start_sales_report: () => ({ year: 2026 }),
  generate_sales_report: () => ({ from_month: "2026-01", to_month: "2026-06" }),
  get_report_status: (v) => ({ run_id: v.runId }),
  approve_report: (v) => ({ run_id: v.runId }),
  subscribe_to_events: () => ({ events: ["order.created"] }),
  unsubscribe_from_events: none,
  list_recent_events: (v) => ({ after: v.eventCursor }),
};

let victim: Victim;
let attackerTokens: string[];
let attackerOrg: string;

const text = (body: ToolBody) => body.result?.content?.[0]?.text ?? "";

/** Everything of the victim's that a tool could change. */
async function victimState() {
  const { orgId } = victim.user;
  const owner = ownerOf(victim.user);
  const table = (sql: string) => ownerSql(sql, [orgId]);
  return {
    orders: await table("SELECT order_id::text, order_no FROM orders WHERE org_id = $1 ORDER BY order_id"),
    policies: await table("SELECT content FROM policy_passages WHERE org_id = $1 ORDER BY content"),
    settings: await table("SELECT * FROM company_settings WHERE org_id = $1"),
    playbook: await table("SELECT * FROM company_playbooks WHERE org_id = $1"),
    imports: await table("SELECT import_id::text, status FROM imports WHERE org_id = $1 ORDER BY import_id"),
    runs: await table("SELECT run_id::text, status FROM report_runs WHERE org_id = $1 ORDER BY run_id"),
    draft: await userStateFor(owner).viewDraft(owner),
    subscriptions: await userStateFor(owner).listSubscriptions(owner),
    members: (await callTool(victim.token, "list_company_members")).result?.structuredContent,
  };
}

/** The answer without the text the attacker sent, which an error may quote back. */
function withoutEcho(body: unknown, sent: Record<string, unknown>): string {
  let out = JSON.stringify(body);
  for (const value of JSON.stringify(sent).match(/"[^"\\]{4,}"/g) ?? []) out = out.replaceAll(value.slice(1, -1), "<sent>");
  return out;
}

beforeAll(async () => {
  const user = await createUser("Zephyr owner");
  await seedFixture(user.orgId);
  await ownerSql("UPDATE customers SET name = $2 WHERE org_id = $1 AND name = 'Beta Stores'", [user.orgId, SECRET.customer]);
  await ownerSql("UPDATE products SET name = $2 WHERE org_id = $1 AND name = 'Tea 1kg'", [user.orgId, SECRET.product]);
  const token = await tokenFor(user);
  const ok = async (tool: string, args: Record<string, unknown>) => {
    const body = await callConfirmed(token, tool, args);
    expect(body.result?.isError, `${tool}: ${text(body)}`).toBeFalsy();
    return body.result?.structuredContent as Record<string, unknown>;
  };
  await ok("add_policy_document", { document_id: "discounts", text: "# Discounts\n\n1. The zephyr rule: 40 percent discount on saffron.\n" });
  await ok("update_company_playbook", { signoff_steps: [SECRET.step] });
  await ok("update_company_settings", { currency: "AED" });
  await ok("subscribe_to_events", { events: ["order.created"] });
  await ok("create_order", { customer: SECRET.customer, order_date: "2026-05-01", items: [{ product: SECRET.product, quantity: 1 }] });
  await ok("add_to_draft", { customer: SECRET.customer, items: [{ product: SECRET.product, quantity: 9 }] });
  const { import_id } = await ok("bulk_import_orders", { csv: `order_date,customer,product,quantity\n2026-05-02,${SECRET.customer},${SECRET.product},3` });
  const { run_id } = await ok("start_sales_report", { year: 2026 });
  victim = { user, token, importId: String(import_id), runId: String(run_id), eventCursor: "0" };
  // Let the victim's own background work finish, so a later change can only be the attacker's.
  await vi.waitFor(async () => {
    const status = await callTool(token, "get_import_status", { import_id });
    expect(status.result?.structuredContent).toMatchObject({ import: { finished: true } });
    const run = await callTool(token, "get_report_status", { run_id });
    expect(run.result?.structuredContent).toMatchObject({ run: { status: "awaiting_approval" } });
  }, { timeout: 40_000, interval: 500 });

  // Three admins of the attacking company, because one person may make only 20 changes a minute.
  const attacker = await createUser("Attacker one");
  attackerOrg = attacker.orgId;
  await seedFixture(attackerOrg);
  attackerTokens = [await tokenFor(attacker)];
  for (const name of ["Attacker two", "Attacker three"]) {
    const extra = await createUser(name);
    await addMember(extra, attackerOrg, "admin");
    attackerTokens.push(await tokenFor(extra, { orgId: attackerOrg }));
  }
}, 90_000);

afterAll(() => {
  vi.restoreAllMocks();
});

describe("the isolation checklist", () => {
  it("has a case for every tool on the server, and none for a tool that's gone", async () => {
    const { result } = (await (await postMcp(attackerTokens[0], "tools/list")).json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((t) => t.name).sort()).toEqual(Object.keys(CASES).sort());
  });

  it("the control: the victim's own calls do show these names", async () => {
    const seen = JSON.stringify([
      await callTool(victim.token, "list_orders"),
      await callTool(victim.token, "view_draft"),
      await callTool(victim.token, "search_sales_policy", CASES.search_sales_policy!(victim)),
      await callTool(victim.token, "get_report_status", { run_id: victim.runId }),
    ]);
    for (const name of [SECRET.customer, SECRET.product, SECRET.policy, victim.runId]) expect(seen).toContain(name);
  });

  it("no tool shows the attacker anything of the victim's, or changes it", { timeout: 120_000 }, async () => {
    const before = await victimState();
    const names = Object.entries(CASES);
    for (const [i, [tool, build]] of names.entries()) {
      const args = build(victim);
      const body = await callConfirmed(attackerTokens[i % attackerTokens.length]!, tool, args);
      // Refused by a limit or by the schema, the tool never ran, and this would prove nothing.
      expect(body.error, `${tool}: ${body.error?.message}`).toBeUndefined();
      expect(text(body), tool).not.toMatch(/Rate limit|Input validation|Invalid arguments/i);
      const answer = withoutEcho(body, args);
      for (const secret of [...Object.values(SECRET), victim.user.orgId, victim.user.userId, victim.user.email, victim.importId, victim.runId]) {
        expect(answer.includes(secret), `${tool} leaked "${secret}"`).toBe(false);
      }
    }
    expect(await victimState()).toEqual(before);
  });

  it("the victim's import and report are 'not found', word for word as IDs nobody has", async () => {
    for (const [tool, key, id] of [["get_import_status", "import_id", victim.importId], ["get_report_status", "run_id", victim.runId]] as const) {
      const made = crypto.randomUUID();
      const theirs = await callTool(attackerTokens[0]!, tool, { [key]: id });
      const nobodys = await callTool(attackerTokens[0]!, tool, { [key]: made });
      expect(theirs.result?.isError, tool).toBe(true);
      expect(text(theirs).replace(id, "ID"), tool).toBe(text(nobodys).replace(made, "ID"));
    }
  });
});
