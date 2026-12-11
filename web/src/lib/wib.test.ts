// Nothing here may depend on the machine's zone: the file runs under
// America/New_York (UTC-5, the "wrong side" of WIB), set before the module
// under test is loaded, so `make test-web` catches a regression.
import { describe, expect, test } from "vitest";

process.env.TZ = "America/New_York";
const { addDays, formatDayMonth, formatDayMonthYear, formatWeekdayDayMonth, todayWIB, weekWIB } = await import("./wib");

const at = (iso: string) => Date.parse(iso);

describe("wib", () => {
  test("the process zone really is America/New_York", () => {
    expect(new Date(Date.UTC(2026, 11, 14, 12)).getTimezoneOffset()).toBe(300);
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("America/New_York");
  });

  test("todayWIB: 2026-12-14T16:59:59Z → 2026-12-14; 2026-12-14T17:00:00Z → 2026-12-15", () => {
    expect(todayWIB(at("2026-12-14T16:59:59Z"))).toBe("2026-12-14");
    expect(todayWIB(at("2026-12-14T17:00:00Z"))).toBe("2026-12-15");
    expect(todayWIB(at("2026-12-31T17:00:00Z"))).toBe("2027-01-01");
    expect(todayWIB()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("weekWIB on Sunday 2026-12-20 is 2026-12-14..2026-12-20; on Monday 2026-12-21 it is 2026-12-21..2026-12-27", () => {
    expect(weekWIB(at("2026-12-20T12:00:00+07:00"))).toEqual({ from: "2026-12-14", to: "2026-12-20" });
    expect(weekWIB(at("2026-12-20T23:59:59+07:00"))).toEqual({ from: "2026-12-14", to: "2026-12-20" });
    expect(weekWIB(at("2026-12-21T00:00:00+07:00"))).toEqual({ from: "2026-12-21", to: "2026-12-27" });
    expect(weekWIB(at("2026-12-31T10:00:00+07:00"))).toEqual({ from: "2026-12-28", to: "2027-01-03" });
  });

  test("addDays crosses months, years and leap days", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2027-01-02", -3)).toBe("2026-12-30");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-12-14", 0)).toBe("2026-12-14");
  });

  test("Indonesian short dates", () => {
    expect(formatDayMonth("2026-12-03")).toBe("3 Des");
    expect(formatDayMonth("2026-08-17")).toBe("17 Agu");
    expect(formatDayMonth("2026-05-01")).toBe("1 Mei");
    expect(formatWeekdayDayMonth("2026-12-22")).toBe("Sel, 22 Des"); // ruling F15: 22 Des 2026 is a Tuesday
    expect(formatWeekdayDayMonth("2026-12-21")).toBe("Sen, 21 Des");
    expect(formatWeekdayDayMonth("2026-12-20")).toBe("Min, 20 Des");
    expect(formatDayMonthYear("2026-12-03")).toBe("3 Des 2026");
    expect(formatDayMonthYear("2027-01-10")).toBe("10 Jan 2027");
  });
});
