import { expect, test } from "vitest";
import {
  analyticsPath,
  bucketFromSearch,
  customRangeError,
  overviewPath,
  rangeCaption,
  rangeFromSearch,
  rangeToSearch,
  topN,
  updatedText,
} from "./analytics";
import { EMPTY_FILTER, type FilterSpecV1 } from "./filter";
import { formatNumber } from "./number";

const TODAY = "2026-12-12";
const range = (qs: string) => rangeFromSearch(new URLSearchParams(qs), TODAY);

test("rangeFromSearch: default 90 days ending today (WIB); range=365; custom from/to; invalid → default", () => {
  const d90 = { from: "2026-09-14", to: TODAY, preset: "90" };
  expect(range("")).toEqual(d90);
  expect(range("range=30")).toEqual({ from: "2026-11-13", to: TODAY, preset: "30" });
  expect(range("range=365")).toEqual({ from: "2025-12-13", to: TODAY, preset: "365" });
  expect(range("from=2026-01-05&to=2026-02-01")).toEqual({ from: "2026-01-05", to: "2026-02-01", preset: "custom" });
  // 366 days is the most the api answers.
  expect(range("from=2025-12-12&to=2026-12-12").preset).toBe("custom");
  for (const bad of ["range=7", "from=2026-01-05", "from=x&to=2026-02-01", "from=2026-02-30&to=2026-03-01", "from=2026-02-02&to=2026-02-01", "from=2025-12-11&to=2026-12-12"]) {
    expect(range(bad), bad).toEqual(d90);
  }
});

test("rangeToSearch keeps the other params and leaves the default out of the URL", () => {
  const base = new URLSearchParams("type=bug&from=2026-01-01&to=2026-01-02&bucket=day");
  expect(rangeToSearch(base, { preset: "30" }).toString()).toBe("type=bug&bucket=day&range=30");
  expect(rangeToSearch(base, { preset: "90" }).toString()).toBe("type=bug&bucket=day");
  expect(rangeToSearch(new URLSearchParams("range=30"), { from: "2026-01-05", to: "2026-02-01" }).toString()).toBe("from=2026-01-05&to=2026-02-01");
});

test("custom range: both dates, in order, at most 366 days", () => {
  expect(customRangeError("", "2026-02-01")).toBe("Isi kedua tanggal.");
  expect(customRangeError("2026-02-02", "2026-02-01")).toBe("Tanggal awal harus sebelum atau sama dengan tanggal akhir.");
  expect(customRangeError("2025-12-11", "2026-12-12")).toBe("Rentang maksimal 366 hari.");
  expect(customRangeError("2025-12-12", "2026-12-12")).toBeNull();
  expect(customRangeError("2026-12-12", "2026-12-12")).toBeNull();
});

test("captions: presets by name, a custom range by its dates", () => {
  expect(["range=30", "", "range=180", "range=365"].map((q) => rangeCaption(range(q)))).toEqual(["30 hari terakhir", "90 hari terakhir", "180 hari terakhir", "12 bulan terakhir"]);
  expect(rangeCaption(range("from=2026-01-05&to=2026-02-01"))).toBe("5 Jan – 1 Feb 2026");
  expect(rangeCaption(range("from=2025-12-20&to=2026-02-01"))).toBe("20 Des 2025 – 1 Feb 2026");
  expect(rangeCaption(range("from=2026-01-05&to=2026-01-05"))).toBe("5 Jan 2026");
});

test("analyticsPath drops intake_states and never sends sv", () => {
  const r = range("range=30");
  const spec: FilterSpecV1 = { v: 1, filters: { ...EMPTY_FILTER.filters, type: ["bug"], q: " login ", intake_states: ["pending"] } };
  const url = new URL(analyticsPath("p 1", r, "day", spec), "http://x");
  expect(url.pathname).toBe("/api/projects/p%201/analytics");
  expect(Object.fromEntries(url.searchParams)).toEqual({ from: "2026-11-13", to: TODAY, bucket: "day", filter: JSON.stringify({ v: 1, filters: { type: ["bug"], q: "login" } }) });
  // No filter, no bucket asked: neither is sent (the api picks the bucket).
  const plain = analyticsPath("p1", r, null, { v: 1, filters: { ...EMPTY_FILTER.filters, intake_states: ["pending"] } });
  expect(plain).toBe("/api/projects/p1/analytics?from=2026-11-13&to=2026-12-12");
  expect(plain).not.toContain("sv");
  expect(overviewPath(r)).toBe("/api/analytics/overview?from=2026-11-13&to=2026-12-12");
});

test("bucketFromSearch: only day and week", () => {
  expect(["bucket=day", "bucket=week", "bucket=month", ""].map((q) => bucketFromSearch(new URLSearchParams(q)))).toEqual(["day", "week", null, null]);
});

test("topN: 17 assignees → 15 rows + 'Lainnya' with the sum", () => {
  const people = Array.from({ length: 17 }, (_, i) => ({ key: `u${i}`, label: `Orang ${i}`, value: 20 - i }));
  const out = topN(people, 15, "Lainnya");
  expect(out).toHaveLength(16);
  expect(out.slice(0, 15)).toEqual(people.slice(0, 15));
  expect(out[15]).toEqual({ key: "other", label: "Lainnya", value: 5 + 4, rest: 2 });
  expect(topN(people.slice(0, 15), 15, "Lainnya")).toEqual(people.slice(0, 15));
});

test("numbers and times the Indonesian way, in WIB", () => {
  expect([0, 999, 1204, 1234567, 20.3, 1204.5].map(formatNumber)).toEqual(["0", "999", "1.204", "1.234.567", "20,3", "1.204,5"]);
  expect(updatedText("2026-12-12T03:42:05Z")).toBe("Diperbarui 10.42");
  expect(updatedText("2026-12-11T17:05:00Z")).toBe("Diperbarui 00.05");
});
