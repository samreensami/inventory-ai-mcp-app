import { describe, expect, it } from "vitest";
import { DatabaseUnavailableError, RecoverableError } from "../../src/db/tenant";
import { databaseError, forbidden, missingScope, outcomeOf, readFailure, toolError } from "../../src/tools/errors";

// Step 17, unit group 4: every error a tool returns must tell the model what
// to do next, hold no internals, and be recorded with the right outcome.

const textOf = (result: { content: { text: string }[] }) => result.content[0]?.text ?? "";

describe("what the model reads", () => {
  it("a fixable problem keeps its own message", () => {
    expect(textOf(readFailure(new RecoverableError('No customer named "X".'), "list the orders"))).toBe('No customer named "X".');
  });

  it("anything else gets the safe message, with none of the cause", () => {
    const secret = "password authentication failed for postgres://stockroom_connector:hunter2@host/db";
    for (const error of [new DatabaseUnavailableError(new Error(secret)), new Error(secret), secret, null]) {
      const text = textOf(readFailure(error, "list the orders"));
      expect(text).toBe(textOf(databaseError("list the orders")));
      expect(text).toContain("Could not list the orders");
      expect(text).toContain("Try the same call again");
      expect(text).not.toMatch(/postgres|hunter2/);
    }
  });

  it("a missing scope names the scope and the action", () => {
    const text = textOf(missingScope("sales:write", "create orders"));
    expect(text).toContain("Forbidden (403)");
    expect(text).toContain('"sales:write"');
    expect(text).toContain("create orders");
  });
});

describe("what the audit log records", () => {
  it("each kind of result has its own outcome", () => {
    expect(outcomeOf({ content: [] })).toBe("ok");
    expect(outcomeOf(undefined)).toBe("ok");
    expect(outcomeOf(toolError("x"))).toBe("error");
    expect(outcomeOf(toolError("x", "rate_limited"))).toBe("rate_limited");
    expect(outcomeOf(forbidden("Admins only."))).toBe("refused");
    expect(outcomeOf(missingScope("sales:write", "x"))).toBe("refused");
    expect(outcomeOf({ resultType: "input_required" })).toBe("asked");
    // An error the SDK made, which our helpers never saw.
    expect(outcomeOf({ isError: true, content: [] })).toBe("error");
  });

  it("the outcome stays on the server: the client's copy of the result doesn't have it", () => {
    expect(Object.keys(toolError("x", "refused")).sort()).toEqual(["content", "isError"]);
  });
});
