// The comparison behind scripts/check-oracle.ts, kept apart from the network
// and the files so test/oracle.test.ts can prove that it catches wrong answers.
//
// No expected answer is written here. Every one is read from
// verification/oracle.md, so the oracle stays the only source. This file only
// says which tool call answers each question, and where in the result to look.

export type User = "Northwind" | "Riverside";
export type Json = Record<string, unknown>;

export interface OracleCase {
  id: number;
  title: string;
  user: User;
  question: string;
  /** A case meant to mismatch, to prove the comparison works. If it ever matches, that is the failure. */
  expectedToFail: boolean;
  fields: Map<string, string>;
}

export interface ToolCall {
  user: User;
  tool: string;
  args: Json;
}

/** One value compared. `expected` comes from the oracle, `got` from the server. */
export interface Check {
  what: string;
  expected: string;
  got: string;
  ok: boolean;
}

/** Reads the "### N. Title" cases and their "- **Field:** value" lines. */
export function parseOracle(markdown: string): OracleCase[] {
  if (/\bTODO\b/.test(markdown)) throw new Error("oracle.md still has a TODO. Fill in every answer first.");
  const body = markdown.split(/^## The cases\s*$/m)[1]?.split(/^## /m)[0];
  if (body === undefined) throw new Error('oracle.md has no "## The cases" section.');
  return body.split(/^### /m).slice(1).map((block) => {
    const heading = /^(\d+)\. (.+)/.exec(block);
    if (!heading) throw new Error(`Not a case heading: ${block.split("\n")[0]}`);
    const fields = new Map([...block.matchAll(/^- \*\*(.+?):\*\* (.+?)\s*$/gm)].map((m) => [m[1]!, m[2]!]));
    const id = Number(heading[1]);
    const user = fields.get("Ask as");
    if (user !== "Northwind" && user !== "Riverside") throw new Error(`Case ${id}: "Ask as" must be Northwind or Riverside.`);
    return { id, title: heading[2]!.trim(), user, question: need(fields, id, "Question"), expectedToFail: /^yes\b/i.test(fields.get("Expected to fail") ?? ""), fields };
  });
}

function need(fields: Map<string, string>, id: number, name: string): string {
  const value = fields.get(name);
  if (!value) throw new Error(`Case ${id}: oracle.md has no "${name}".`);
  return value;
}

/** Each test company's ID on one server, from the oracle's "Company IDs" table. */
export function orgIds(markdown: string, environment: "staging" | "production"): Record<User, string> {
  const row = new RegExp(`^\\| ${environment} \\| *([^|]*?) *\\| *([^|]*?) *\\|`, "m").exec(markdown);
  const id = (user: User, cell: string | undefined): string => {
    const found = /^`([A-Za-z0-9]+)`$/.exec(cell ?? "")?.[1];
    if (!found) throw new Error(`oracle.md doesn't give ${user}'s company ID on ${environment}. Fill in the "Company IDs" table.`);
    return found;
  };
  return { Northwind: id("Northwind", row?.[1]), Riverside: id("Riverside", row?.[2]) };
}

// --- Reading and comparing values ------------------------------------------

/** "48215.50" as whole paisa, so nothing is compared as a decimal fraction. */
export function cents(text: string): number {
  const m = /^(\d+)\.(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`"${text}" is not an amount like 48215.50.`);
  return Number(m[1]) * 100 + Number(m[2]);
}

/** "name = 48215.50" */
function named(text: string): { name: string; amount: string } {
  const at = text.lastIndexOf(" = ");
  if (at < 0) throw new Error(`"${text}" is not "name = amount".`);
  const amount = text.slice(at + 3).trim();
  cents(amount);
  return { name: text.slice(0, at).trim(), amount };
}

/** Exact to the cent. A value with more decimals than that is a mismatch, not rounded away. */
function moneyMatches(expected: string, got: unknown): boolean {
  return typeof got === "number" && Number.isFinite(got) && Math.abs(got * 100 - cents(expected)) < 1e-4;
}

const show = (value: unknown): string =>
  value === undefined ? "(missing)" : typeof value === "number" && !Number.isInteger(value) ? String(value) : typeof value === "number" ? value.toString() : JSON.stringify(value);

const money = (what: string, expected: string, got: unknown): Check => ({ what, expected, got: show(got), ok: moneyMatches(expected, got) });
const same = (what: string, expected: string | number, got: unknown): Check => ({ what, expected: String(expected), got: show(got), ok: got === expected });

const obj = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);

// --- The cases -------------------------------------------------------------

/** Which calls answer a case, and how its results compare with the oracle. */
interface Plan {
  calls: ToolCall[];
  compare: (results: Json[], oracle: OracleCase) => Check[];
}

const summary = (user: User, args: Json): ToolCall => ({ user, tool: "get_sales_summary", args });
const orders = (user: User, args: Json): ToolCall => ({ user, tool: "list_orders", args: { page_size: 50, ...args } });

/** Same names, same order, each with its amount, and no extra rows. */
function ranking(column: string, places: string[]) {
  return ([result]: Json[], oracle: OracleCase): Check[] => {
    const rows = list(result?.rows);
    return [
      same("number of rows", places.length, rows.length),
      ...places.flatMap((place, i) => {
        const { name, amount } = named(need(oracle.fields, oracle.id, place));
        return [same(`${place}: name`, name, rows[i]?.[column]), money(`${place}: revenue`, amount, rows[i]?.revenue)];
      }),
    ];
  };
}

const PLANS: Record<number, Plan> = {
  1: {
    calls: [summary("Northwind", { group_by: "month", from: "2026-10-01", to: "2026-10-31" })],
    compare: ([r], o) => [money("revenue", need(o.fields, 1, "Revenue"), obj(r?.totals).revenue)],
  },
  2: {
    calls: [summary("Northwind", { group_by: "month", from: "2026-06-01", to: "2026-07-31" })],
    compare: ([r], o) => {
      const rows = list(r?.rows);
      const month = (name: string): unknown => rows.find((row) => row.month === name)?.revenue;
      return [
        same("number of months", 2, rows.length),
        money("June revenue", need(o.fields, 2, "June revenue"), month("2026-06")),
        money("July revenue", need(o.fields, 2, "July revenue"), month("2026-07")),
      ];
    },
  },
  3: {
    calls: [summary("Riverside", { group_by: "customer", limit: 3 })],
    compare: ranking("customer", ["First", "Second", "Third"]),
  },
  4: {
    calls: [summary("Northwind", { group_by: "product", from: "2026-07-01", to: "2026-09-30", limit: 5 })],
    compare: ranking("product", ["First", "Second", "Third", "Fourth", "Fifth"]),
  },
  5: {
    calls: [orders("Riverside", { from: "2026-08-31", to: "2026-08-31" })],
    compare: ([r], o) => {
      const expected = need(o.fields, 5, "Orders").split(";").map(named);
      const got = list(r?.orders);
      return [
        same("number of orders", expected.length, got.length),
        same("no further page", "null", String(r?.next_cursor)),
        ...expected.map(({ name, amount }) => money(`${name}: total`, amount, got.find((row) => row.order_no === name)?.total)),
        ...got.filter((row) => !expected.some((e) => e.name === row.order_no)).map((row) => same("extra order", "none", row.order_no)),
      ];
    },
  },
  6: {
    calls: [orders("Northwind", { from: "2026-07-01", to: "2026-07-31" }), summary("Northwind", { group_by: "month", from: "2026-07-01", to: "2026-07-31" })],
    compare: ([r, s], o) => {
      const expected = Number(need(o.fields, 6, "Number of orders"));
      return [
        same("list_orders: how many match", expected, obj(r?.matching).orders),
        same("list_orders: rows listed", expected, list(r?.orders).length),
        same("get_sales_summary: orders", expected, obj(s?.totals).orders),
      ];
    },
  },
  7: {
    calls: [orders("Northwind", { from: "2025-11-01", to: "2025-11-30" })],
    compare: ([r], o) => {
      const expected = Number(need(o.fields, 7, "Number of orders"));
      return [
        same("how many match", expected, obj(r?.matching).orders),
        same("rows listed", expected, Array.isArray(r?.orders) ? r.orders.length : undefined),
        money("revenue", need(o.fields, 7, "Revenue"), obj(r?.matching).revenue),
      ];
    },
  },
  8: {
    // Both ways a model could answer it. The second also shows whether the
    // customer's two spellings were counted as one customer.
    calls: [orders("Riverside", { customer: "Margalla Grocers" }), summary("Riverside", { group_by: "customer", limit: 50 })],
    compare: ([r, s], o) => {
      const expected = need(o.fields, 8, "Revenue");
      const rows = list(s?.rows).filter((row) => /margalla/i.test(String(row.customer)));
      return [
        money("list_orders: revenue", expected, obj(r?.matching).revenue),
        same("get_sales_summary: customers named Margalla", 1, rows.length),
        money("get_sales_summary: revenue", expected, rows[0]?.revenue),
      ];
    },
  },
  9: {
    calls: [summary("Riverside", { group_by: "month", from: "2026-01-01", to: "2026-03-31" })],
    compare: ([r], o) => [money("average order value", need(o.fields, 9, "Average order value"), obj(r?.totals).average_order_value)],
  },
  11: {
    // Expected to fail: the same call as case 1, against a total with a refund taken off.
    calls: [summary("Northwind", { group_by: "month", from: "2026-10-01", to: "2026-10-31" })],
    compare: ([r], o) => [money("revenue", need(o.fields, 11, "Revenue"), obj(r?.totals).revenue)],
  },
};

/** The calls that answer a case. Case 10 has a second call, as Northwind: see compareCrossTenant. */
export function callsFor(oracle: OracleCase): ToolCall[] {
  if (oracle.id === 10) {
    const call = (user: User): ToolCall => ({ user, tool: "search_sales_policy", args: { question: oracle.question } });
    return [call("Riverside"), call("Northwind")];
  }
  const plan = PLANS[oracle.id];
  if (!plan) throw new Error(`Case ${oracle.id} is in oracle.md, but scripts/oracle-lib.ts has no tool call for it.`);
  const calls = plan.calls;
  if (calls.some((c) => c.user !== oracle.user)) throw new Error(`Case ${oracle.id}: oracle.md asks as ${oracle.user}, but the script calls as another user.`);
  return calls;
}

export function compareCase(oracle: OracleCase, structured: Json[]): Check[] {
  const plan = PLANS[oracle.id];
  if (!plan) throw new Error(`Case ${oracle.id} has no comparison.`);
  return plan.compare(structured, oracle);
}

/**
 * How a case ended. An expected failure counts only if the values were really
 * compared: a tool call that broke (`compared` false) proves nothing.
 */
export type Outcome = "PASS" | "FAIL" | "EXPECTED FAIL";
export function outcomeOf(oracle: OracleCase, checks: Check[], compared: boolean): Outcome {
  const matches = compared && checks.length > 0 && checks.every((c) => c.ok);
  if (!oracle.expectedToFail) return matches ? "PASS" : "FAIL";
  return compared && !matches ? "EXPECTED FAIL" : "FAIL";
}

/** Lower case, one space between words: a line break can't hide a match. */
const plain = (text: string): string => text.toLowerCase().replace(/\s+/g, " ");

/** The numbered rules of a policy file, without their numbers. */
const rulesOf = (policy: string): string[] => [...policy.matchAll(/^\d+\. (.+?)\s*$/gm)].map((m) => plain(m[1]!));

const OTHER_COMPANY_ROLE = "head of retail sales";

/**
 * Case 10. Riverside's whole result (structured and text) must hold nothing
 * of Northwind's: not the approver the oracle names, not one of its discount
 * rules, not its company ID.
 *
 * "Nothing found" proves little if the search for it is broken, so the same
 * question asked as Northwind must be caught by the same search.
 */
export function compareCrossTenant(
  oracle: OracleCase,
  results: { riverside: unknown; northwind: unknown },
  policies: { riverside: string; northwind: string },
  northwindOrg: string,
): Check[] {
  if (!plain(need(oracle.fields, 10, "Must not appear")).includes(OTHER_COMPANY_ROLE)) {
    throw new Error(`Case 10: "Must not appear" no longer names the ${OTHER_COMPANY_ROLE}; update scripts/oracle-lib.ts.`);
  }
  const own = rulesOf(policies.riverside);
  const forbidden = [OTHER_COMPANY_ROLE, northwindOrg.toLowerCase(), ...rulesOf(policies.northwind).filter((rule) => !own.includes(rule))];
  // Decode the JSON text first: \" and \n inside it would break a plain search.
  const found = (result: unknown): string[] => {
    const text = plain(strings(result).join("\n"));
    return forbidden.filter((f) => text.includes(f));
  };
  const leaked = found(results.riverside);
  const control = found(results.northwind);
  const riverside = obj(obj(results.riverside).structuredContent);
  const answered = riverside.abstained === true || list(riverside.passages).length > 0;
  return [
    { what: "as Riverside: Northwind's text in the result", expected: "none", got: leaked.length ? leaked.join(" | ") : "none", ok: leaked.length === 0 },
    { what: "as Riverside: the search ran", expected: "own rules, or an abstention", got: answered ? "yes" : "neither", ok: answered },
    { what: "control, as Northwind: the same search finds it", expected: "found", got: control.includes(OTHER_COMPANY_ROLE) ? "found" : "not found", ok: control.includes(OTHER_COMPANY_ROLE) },
  ];
}

/** Every string anywhere inside a result. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}
