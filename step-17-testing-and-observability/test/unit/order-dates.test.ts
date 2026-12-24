import { afterEach, describe, expect, it, vi } from "vitest";
import { latestAllowedDate, todayUtc } from "../../src/tools/create-order";

// Step 17, unit group 6: "today" and "not in the future" around midnight UTC,
// where Karachi is already in tomorrow. A test that runs at noon never sees it.

const at = (now: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });

afterEach(() => {
  vi.useRealTimers();
});

describe("order dates", () => {
  it.each([
    ["one second before midnight", "2026-12-24T23:59:59Z", "2026-12-24", "2026-12-25"],
    ["at midnight", "2026-12-25T00:00:00Z", "2026-12-25", "2026-12-26"],
    ["the last second of a year", "2026-12-31T23:59:59Z", "2026-12-31", "2027-01-01"],
    ["the day before a leap day", "2028-02-28T12:00:00Z", "2028-02-28", "2028-02-29"],
  ])("%s", (_when, now, today, latest) => {
    at(now);
    expect(todayUtc()).toBe(today);
    expect(latestAllowedDate()).toBe(latest);
  });

  it("someone in Karachi just after their midnight can use their own date", () => {
    // 00:30 on the 25th in Karachi (UTC+5) is 19:30 on the 24th in UTC.
    at("2026-12-25T00:30:00+05:00");
    expect(todayUtc()).toBe("2026-12-24");
    expect("2026-12-25" <= latestAllowedDate()).toBe(true);
    expect("2026-12-26" <= latestAllowedDate()).toBe(false);
  });
});
