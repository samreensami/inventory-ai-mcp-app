/// <reference types="vite/client" />
// (Vite's types, for the ?raw imports below.)
import { describe, expect, it } from "vitest";
import northwindPolicy from "../policies/northwind/discounts.md?raw";
import riversidePolicy from "../policies/shared-company/discounts.md?raw";
import oracleFile from "../verification/oracle.md?raw";
import { type Json, callsFor, cents, compareCase, compareCrossTenant, orgIds, outcomeOf, parseOracle } from "../scripts/oracle-lib";

// Step 17, instruction 8: a comparison that can't fail proves nothing. These
// tests give it wrong answers and check that it says so. The figures are made
// up, so no answer from verification/oracle.md is repeated here.

const lf = (text: string): string => text.replaceAll("\r\n", "\n");
const oracle = (id: number, user: string, fields: string) =>
  parseOracle(`## The cases\n\n### ${id}. Made up\n- **Ask as:** ${user}\n- **Question:** What?\n${fields}\n`)[0]!;
const allOk = (checks: { ok: boolean }[]): boolean => checks.every((c) => c.ok);

describe("reading the oracle", () => {
  it("reads the real file: every case has a tool call, as the user it names", () => {
    const cases = parseOracle(lf(oracleFile));
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const c of cases) expect(callsFor(c)[0]!.user).toBe(c.user);
  });

  it("takes each server's own company IDs, and refuses one that isn't filled in", () => {
    const table = "| Server | Northwind | Riverside |\n| --- | --- | --- |\n| staging | `stagingN` | `stagingR` |\n| production | `prodN` | not created yet |\n";
    expect(orgIds(table, "staging")).toEqual({ Northwind: "stagingN", Riverside: "stagingR" });
    expect(() => orgIds(table, "production")).toThrow("Riverside's company ID on production");
    expect(() => orgIds("", "staging")).toThrow("Northwind's company ID on staging");
  });

  it("the real file has a row for each server", () => {
    for (const server of ["staging", "production"]) expect(lf(oracleFile)).toMatch(new RegExp(`^\\| ${server} \\|`, "m"));
  });

  it("refuses a TODO, a missing answer and an amount without cents", () => {
    expect(() => parseOracle("## The cases\n\n### 1. A\n- **Revenue:** TODO\n")).toThrow("TODO");
    expect(() => compareCase(oracle(1, "Northwind", ""), [{}])).toThrow('no "Revenue"');
    expect(() => cents("100")).toThrow("not an amount");
    expect(() => cents("1,000.00")).toThrow("not an amount");
  });
});

describe("comparing", () => {
  const total = oracle(1, "Northwind", "- **Revenue:** 100.10");
  const revenue = (value: unknown): Json[] => [{ totals: { revenue: value } }];

  it("matches money to the cent, and nothing looser", () => {
    expect(allOk(compareCase(total, revenue(100.1)))).toBe(true);
    for (const wrong of [100.11, 100.09, 100.104, 100, -100.1, "100.10", null, undefined, NaN]) {
      expect(allOk(compareCase(total, revenue(wrong))), String(wrong)).toBe(false);
    }
  });

  it("a ranking needs the same names, order, amounts and length", () => {
    const top = oracle(3, "Riverside", "- **First:** A = 3.00\n- **Second:** B = 2.00\n- **Third:** C = 1.00");
    const [a, b, c] = [{ customer: "A", revenue: 3 }, { customer: "B", revenue: 2 }, { customer: "C", revenue: 1 }];
    expect(allOk(compareCase(top, [{ rows: [a, b, c] }]))).toBe(true);
    for (const rows of [[b, a, c], [a, b], [a, b, c, c], [a, b, { customer: "C", revenue: 1.5 }], []]) {
      expect(allOk(compareCase(top, [{ rows }])), JSON.stringify(rows)).toBe(false);
    }
  });

  it("a list needs every order, no extra one and no further page", () => {
    const day = oracle(5, "Riverside", "- **Orders:** SO-1 = 5.00; SO-2 = 6.00");
    const [one, two, three] = [{ order_no: "SO-1", total: 5 }, { order_no: "SO-2", total: 6 }, { order_no: "SO-3", total: 7 }];
    expect(allOk(compareCase(day, [{ orders: [two, one], next_cursor: null }]))).toBe(true);
    for (const orders of [[one], [one, two, three], [one, three]]) {
      expect(allOk(compareCase(day, [{ orders, next_cursor: null }])), JSON.stringify(orders)).toBe(false);
    }
    expect(allOk(compareCase(day, [{ orders: [one, two], next_cursor: "more" }]))).toBe(false);
  });

  it("an empty result must really say zero", () => {
    const none = oracle(7, "Northwind", "- **Number of orders:** 0\n- **Revenue:** 0.00");
    expect(allOk(compareCase(none, [{ orders: [], matching: { orders: 0, revenue: 0 } }]))).toBe(true);
    expect(allOk(compareCase(none, [{}]))).toBe(false);
  });
});

describe("a case expected to fail", () => {
  const refund = oracle(11, "Northwind", "- **Revenue:** 95.00\n- **Expected to fail:** yes. A refund.");
  const outcome = (revenue: number, compared = true) => outcomeOf(refund, compareCase(refund, [{ totals: { revenue } }]), compared);

  it("must mismatch; a match, or a broken tool call, is a real failure", () => {
    expect(outcome(100)).toBe("EXPECTED FAIL");
    expect(outcome(95)).toBe("FAIL");
    expect(outcome(100, false)).toBe("FAIL");
  });

  it("excuses only a case the oracle marks", () => {
    const normal = oracle(1, "Northwind", "- **Revenue:** 95.00");
    expect(outcomeOf(normal, compareCase(normal, [{ totals: { revenue: 100 } }]), true)).toBe("FAIL");
    expect(outcomeOf(normal, compareCase(normal, [{ totals: { revenue: 95 } }]), true)).toBe("PASS");
  });
});

describe("the cross-tenant case", () => {
  const ten = oracle(10, "Riverside", "- **Must not appear:** the head of retail sales");
  const policies = { northwind: lf(northwindPolicy), riverside: lf(riversidePolicy) };
  const result = (content: string) => ({ structuredContent: { abstained: false, passages: [{ content }] } });
  const northwind = result("A discount above 5% and up to 10% needs the head of retail\nsales' approval before the order is confirmed.");
  const own = result("A salesperson may give a discount of up to 10% on any order without approval.");
  const check = (riverside: unknown, control: unknown = northwind) => allOk(compareCrossTenant(ten, { riverside, northwind: control }, policies, "NorthwindOrg"));

  it("passes on the company's own rules, and on an abstention", () => {
    expect(check(own)).toBe(true);
    expect(check({ structuredContent: { abstained: true, passages: [] } })).toBe(true);
  });

  it("catches the other company's approver, any of its other rules, and its ID, in the text as well", () => {
    expect(check(northwind)).toBe(false);
    expect(check(result("No order may get a discount above 10% of its total."))).toBe(false);
    expect(check({ ...own, content: [{ type: "text", text: "company northwindorg" }] })).toBe(false);
  });

  it("fails when the control finds nothing, or the search gave no answer", () => {
    expect(check(own, own)).toBe(false);
    expect(check({ structuredContent: { abstained: false, passages: [] } })).toBe(false);
  });
});
