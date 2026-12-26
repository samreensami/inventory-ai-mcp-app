import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCount, formatDate, formatMoney } from "../../widgets/shared/format";
import { errorOf, structuredOf, textOf } from "../../widgets/shared/toolResult";

// Step 17, unit group 1: how the widgets turn a tool's answer into what a
// person reads. The other widget tests check the HTML and the data we SEND;
// only these catch a wrong figure or date made on the last step.

afterEach(() => {
  vi.restoreAllMocks();
});

describe("money and counts", () => {
  it("shows two decimals and separators, in the host's language", () => {
    expect(formatMoney(1010, "en-US")).toBe("1,010.00");
    expect(formatMoney(1234567.5, "de-DE")).toBe("1.234.567,50");
    expect(formatCount(12345, "en-US")).toBe("12,345");
  });

  it("rounds to the cent, and keeps zero and refunds readable", () => {
    expect(formatMoney(0.005, "en-US")).toBe("0.01");
    expect(formatMoney(0, "en-US")).toBe("0.00");
    expect(formatMoney(-250.4, "en-US")).toBe("-250.40");
  });
});

describe("dates", () => {
  it.each([
    ["2026-01-31", "Jan 31, 2026"],
    ["2026-12-31", "Dec 31, 2026"],
    ["2027-01-01", "Jan 1, 2027"],
    ["2028-02-29", "Feb 29, 2028"],
  ])("%s stays the same day", (iso, shown) => {
    expect(formatDate(iso, "en-US")).toBe(shown);
  });

  it("asks for UTC, so a person west of it doesn't see the day before", () => {
    // The tests' own clock is UTC, so a wrong time zone would not show in the text above.
    const format = vi.spyOn(Intl, "DateTimeFormat");
    formatDate("2026-10-31", "en-US");
    expect(format.mock.calls[0]?.[1]).toMatchObject({ timeZone: "UTC" });
  });

  it("shows text that isn't a date as it is, instead of 'Invalid Date'", () => {
    expect(formatDate("not a date", "en-US")).toBe("not a date");
    expect(formatDate("2026-13-40", "en-US")).toBe("2026-13-40");
  });
});

describe("reading a tool result", () => {
  it("accepts only an object as structured content", () => {
    expect(structuredOf({ structuredContent: { orders: [] } })).toEqual({ orders: [] });
    for (const wrong of [undefined, null, "text", 7, [1, 2]]) expect(structuredOf({ structuredContent: wrong })).toBeNull();
  });

  it("joins the text parts and skips everything else", () => {
    const content = [{ type: "text", text: "One" }, { type: "image" }, { type: "text" }, { type: "text", text: "Two " }];
    expect(textOf({ content })).toBe("One\nTwo");
    expect(textOf({})).toBe("");
  });

  it("gives an error a message even when the tool sent none, and gives none when the call worked", () => {
    expect(errorOf({ isError: true, content: [{ type: "text", text: "No such customer." }] })).toBe("No such customer.");
    expect(errorOf({ isError: true })).toBe("The tool reported an error without a message.");
    expect(errorOf({ content: [{ type: "text", text: "Fine" }] })).toBeNull();
  });
});
