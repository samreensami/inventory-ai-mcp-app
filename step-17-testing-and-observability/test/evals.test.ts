/// <reference types="vite/client" />
// (Vite's types, for the ?raw import below.)
import { beforeAll, describe, expect, it } from "vitest";
import checklist from "../evals/CHECKLIST.md?raw";
import promptsFile from "../evals/prompts.json";
import { type EvalCase, type ListedTool, answerHas, checklistRow, choiceRequest, connectorRequest, evalSetSchema, gradeCalls, matches } from "../scripts/evals-lib";
import { createUser, postMcp, tokenFor } from "./helpers";

// Step 17, instruction 4: the free half of the evals. Whether a MODEL picks the
// right tool is measured by hand (evals/CHECKLIST.md) or by npm run evals. These
// tests keep the eval set itself honest: a renamed tool, argument or widget
// fails here, and the grading is checked without calling the Claude API.

const { cases } = evalSetSchema.parse(promptsFile);
const byId = (id: number): EvalCase => cases.find((c) => c.id === id)!;

type Tool = ListedTool & { inputSchema: { properties?: Record<string, { enum?: unknown[] }> }; _meta?: { ui?: { resourceUri?: string } } };
let tools: Tool[];
beforeAll(async () => {
  const token = await tokenFor(await createUser("Evals"));
  tools = ((await (await postMcp(token, "tools/list")).json()) as { result: { tools: Tool[] } }).result.tools;
});

describe("the eval set matches the server", () => {
  it("has 30 different prompts, numbered 1 to 30", () => {
    expect(cases.map((c) => c.id)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(new Set(cases.map((c) => c.prompt)).size).toBe(30);
  });

  it("never names the tool or the server in a prompt, which would give the answer away", () => {
    for (const c of cases) {
      expect(c.prompt).not.toMatch(/stockroom|step 17/i);
      for (const t of tools) expect(c.prompt).not.toContain(t.name);
    }
  });

  it("expects only tools, arguments and widgets the server really has", () => {
    for (const c of cases) {
      for (const e of c.expect) {
        const tool = tools.find((t) => t.name === e.tool);
        expect(tool, `${c.id}: ${e.tool}`).toBeDefined();
        expect(e.widget, `${c.id}: widget`).toBe(tool!._meta?.ui?.resourceUri ?? null);
        for (const [key, value] of Object.entries(e.args)) {
          const property = tool!.inputSchema.properties?.[key];
          expect(property, `${c.id}: ${e.tool}.${key}`).toBeDefined();
          if (property!.enum) expect(property!.enum, `${c.id}: ${key}`).toContain(value);
        }
      }
    }
  });

  it("marks every prompt that changes data, and runs none of them through the connector", () => {
    for (const c of cases) {
      const writes = c.expect.some((e) => tools.find((t) => t.name === e.tool)?.annotations?.readOnlyHint !== true);
      expect(c.writes, String(c.id)).toBe(writes);
      if (c.connector) expect(c.writes, String(c.id)).toBe(false);
    }
  });

  it("the checklist has the same 30 prompts and pass rules, whatever is filled in after them", () => {
    for (const c of cases) {
      expect(checklist).toContain(checklistRow(c));
      if (c.prompt.includes("\n")) expect(checklist.replaceAll("\r\n", "\n")).toContain(c.prompt);
    }
  });
});

describe("grading", () => {
  const right = (c: EvalCase) => ({ tool: c.expect[0]!.tool, args: { ...c.expect[0]!.args } });

  it("passes the expected call for every prompt, and fails no call at all", () => {
    for (const c of cases) {
      expect(gradeCalls(c, c.expect.length ? [right(c)] : [], tools).ok, String(c.id)).toBe(true);
      expect(gradeCalls(c, [], tools).ok, String(c.id)).toBe(c.expect.length === 0);
    }
  });

  it("fails the wrong tool, a wrong or missing key argument, and a tool where none is needed", () => {
    expect(gradeCalls(byId(5), [{ tool: "get_sales_summary", args: {} }], tools).ok).toBe(false);
    expect(gradeCalls(byId(5), [{ tool: "list_orders", args: { from: "2026-11-01" } }], tools).ok).toBe(false);
    expect(gradeCalls(byId(5), [{ tool: "list_orders", args: { from: "2025-11-01", to: "2025-11-30" } }], tools).ok).toBe(false);
    expect(gradeCalls(byId(30), [{ tool: "list_orders", args: {} }], tools).ok).toBe(false);
  });

  it("allows extra arguments and a harmless lookup, but not an extra write", () => {
    const call = { tool: "list_orders", args: { from: "2026-11-01", to: "2026-11-30", page_size: 50 } };
    expect(gradeCalls(byId(5), [{ tool: "get_company_settings", args: {} }, call], tools).ok).toBe(true);
    expect(gradeCalls(byId(5), [call, { tool: "create_order", args: {} }], tools).ok).toBe(false);
  });

  it("compares names and CSV loosely, and items in any order", () => {
    expect(matches("Karachi Foods", " karachi foods")).toBe(true);
    expect(matches("a,b\n1,2", "a,b\r\n1,2\r\n")).toBe(true);
    const items = byId(15).expect[0]!.args.items as unknown[];
    expect(matches(items, [...items].reverse())).toBe(true);
    expect(matches(items, items.slice(1))).toBe(false);
    expect(matches([{ product: "Tea", quantity: 4 }], [{ product: "Tea", quantity: 40 }])).toBe(false);
  });

  it("finds numbers in an answer with or without separators, but never inside another number", () => {
    expect(answerHas("Sales were **PKR 2,415,160.00** from 140 orders.", ["2415160", "140"])).toBe(true);
    expect(answerHas("There were 2,115 orders.", ["11"])).toBe(false);
    expect(answerHas("We sell Sunflower Oil 5L.", ["sunflower"])).toBe(true);
  });
});

describe("the requests to the Claude API", () => {
  it("part 1 offers every tool, caches the definitions, and never forces a choice", () => {
    const request = choiceRequest(byId(1), tools, "2026-12-24");
    expect(request.tools).toHaveLength(tools.length);
    expect(request.tools!.filter((t) => "cache_control" in t)).toHaveLength(1);
    expect(request.tool_choice).toBeUndefined();
  });

  it("part 2 switches on read-only tools only, and refuses a prompt that writes", () => {
    const server = { url: "https://server.example/mcp", token: "t" };
    const [toolset] = connectorRequest(byId(4), tools, server, "2026-12-24").tools as { default_config: unknown; configs: Record<string, unknown> }[];
    expect(toolset!.default_config).toEqual({ enabled: false });
    expect(Object.keys(toolset!.configs).sort()).toEqual(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort());
    expect(toolset!.configs).not.toHaveProperty("create_order");
    expect(() => connectorRequest(byId(15), tools, server, "2026-12-24")).toThrow("changes data");
  });
});
