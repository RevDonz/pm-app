import { describe, expect, test } from "vitest";
import {
  cycleErrorText,
  cycleLength,
  cycleRangeText,
  cycleSelectOptions,
  cycleState,
  defaultCycleDraft,
  groupCycles,
  progressText,
  validateCycleDraft,
} from "./cycles";
import { ApiError } from "./api";
import type { Cycle } from "./types";
import { todayWIB } from "./wib";

function cyc(id: string, name: string, start: string, end: string): Cycle {
  return { id, project_id: "p", name, goal: null, start_date: start, end_date: end, version: 1, created_at: "2026-12-01T00:00:00Z" };
}

test("cycleState and cycleRangeText around WIB midnight", () => {
  const c = cyc("a", "Sprint 12", "2026-12-14", "2026-12-27");
  // 13 Des 23:59 WIB = 13 Des 16:59 UTC: still before the start.
  const before = todayWIB(Date.parse("2026-12-13T16:59:00Z"));
  // 14 Des 00:00 WIB = 13 Des 17:00 UTC: the first day.
  const first = todayWIB(Date.parse("2026-12-13T17:00:00Z"));
  expect(before).toBe("2026-12-13");
  expect(first).toBe("2026-12-14");
  expect(cycleState(c, before)).toBe("upcoming");
  expect(cycleState(c, first)).toBe("current");
  expect(cycleState(c, "2026-12-27")).toBe("current");
  expect(cycleState(c, "2026-12-28")).toBe("ended");

  expect(cycleRangeText(c, "2026-12-24")).toBe("14–27 Des · sisa 4 hari");
  expect(cycleRangeText(c, "2026-12-27")).toBe("14–27 Des · hari terakhir");
  expect(cycleRangeText(c, before)).toBe("14–27 Des · mulai besok");
  expect(cycleRangeText(c, "2026-12-10")).toBe("14–27 Des · mulai 4 hari lagi");
  expect(cycleRangeText(c, "2026-12-28")).toBe("14–27 Des · berakhir");
  // Two months, and a year other than today's.
  expect(cycleRangeText(cyc("b", "S", "2026-12-28", "2027-01-10"), "2026-12-29")).toBe("28 Des – 10 Jan 2027 · sisa 13 hari");
  expect(cycleRangeText(cyc("c", "S", "2025-11-03", "2025-11-16"), "2026-12-11")).toBe("3–16 Nov 2025 · berakhir");
});

test("defaultCycleDraft: 'Sprint 3' after two cycles; start today (WIB), end today + 13", () => {
  const two = [cyc("a", "Sprint 1", "2026-11-01", "2026-11-14"), cyc("b", "Sprint 2", "2026-11-15", "2026-11-28")];
  expect(defaultCycleDraft(two, "2026-12-11")).toEqual({ name: "Sprint 3", start_date: "2026-12-11", end_date: "2026-12-24" });
  expect(defaultCycleDraft([], "2026-12-11")).toEqual({ name: "Sprint 1", start_date: "2026-12-11", end_date: "2026-12-24" });
  // A higher number already used wins; a name that is not "Sprint N" counts only as a cycle.
  expect(defaultCycleDraft([cyc("a", "Sprint 11", "2026-10-01", "2026-10-14"), cyc("b", "Rilis", "2026-10-15", "2026-10-20")], "2026-12-11").name).toBe("Sprint 12");
  // Today already lies in a cycle: start the day after the last one that has not ended (no certain overlap).
  const running = [...two, cyc("c", "Sprint 3", "2026-12-07", "2026-12-20")];
  expect(defaultCycleDraft(running, "2026-12-11")).toEqual({ name: "Sprint 4", start_date: "2026-12-21", end_date: "2027-01-03" });
  // The next cycle starts inside the default two weeks: the draft ends the day before it.
  const soon = [cyc("n", "Sprint 5", "2026-12-18", "2026-12-31")];
  expect(defaultCycleDraft(soon, "2026-12-11")).toEqual({ name: "Sprint 6", start_date: "2026-12-11", end_date: "2026-12-17" });
});

test("cycleSelectOptions: ended cycles hidden except the item's own, shown disabled as 'Sprint 11 (berakhir)'", () => {
  const cycles = [
    cyc("old", "Sprint 10", "2026-11-01", "2026-11-14"),
    cyc("own", "Sprint 11", "2026-11-15", "2026-11-28"),
    cyc("next", "Sprint 13", "2026-12-21", "2027-01-03"),
    cyc("now", "Sprint 12", "2026-12-07", "2026-12-20"),
  ];
  expect(cycleSelectOptions(cycles, "2026-12-11", null)).toEqual([
    { value: "", label: "Tanpa siklus", disabled: false },
    { value: "now", label: "Sprint 12", disabled: false },
    { value: "next", label: "Sprint 13", disabled: false },
  ]);
  expect(cycleSelectOptions(cycles, "2026-12-11", "own")).toEqual([
    { value: "", label: "Tanpa siklus", disabled: false },
    { value: "now", label: "Sprint 12", disabled: false },
    { value: "next", label: "Sprint 13", disabled: false },
    { value: "own", label: "Sprint 11 (berakhir)", disabled: true },
  ]);
  // The item's own cycle that is still open is just one of the options.
  expect(cycleSelectOptions(cycles, "2026-12-11", "now").map((o) => o.value)).toEqual(["", "now", "next"]);
});

test("groupCycles: Berjalan, Akan datang by start, Berakhir newest first", () => {
  const g = groupCycles(
    [cyc("e1", "A", "2026-10-01", "2026-10-14"), cyc("u2", "B", "2027-01-04", "2027-01-17"), cyc("c", "C", "2026-12-07", "2026-12-20"), cyc("u1", "D", "2026-12-21", "2027-01-03"), cyc("e2", "E", "2026-11-01", "2026-11-14")],
    "2026-12-11",
  );
  expect(g.current.map((c) => c.id)).toEqual(["c"]);
  expect(g.upcoming.map((c) => c.id)).toEqual(["u1", "u2"]);
  expect(g.ended.map((c) => c.id)).toEqual(["e2", "e1"]);
});

test("progressText and cycleLength", () => {
  expect(progressText({ metric: "points", scope: 30, done: 18 })).toBe("18 dari 30 poin selesai");
  expect(progressText({ metric: "count", scope: 8, done: 3 })).toBe("3 dari 8 task selesai");
  expect(progressText({ metric: "count", scope: 0, done: 0 })).toBe("Belum ada task");
  expect(cycleLength("2026-12-14", "2026-12-27")).toBe(14);
  expect(cycleLength("2026-12-14", "2026-12-14")).toBe(1);
});

describe("validateCycleDraft and cycleErrorText", () => {
  test("client checks mirror the api", () => {
    expect(validateCycleDraft({ name: "  ", start_date: "2026-12-14", end_date: "2026-12-27", goal: "" })).toEqual({ name: "Nama siklus 1–80 karakter." });
    expect(validateCycleDraft({ name: "S", start_date: "", end_date: "2026-12-27", goal: "" })).toEqual({ dates: "Isi tanggal mulai dan selesai." });
    expect(validateCycleDraft({ name: "S", start_date: "2026-12-14", end_date: "2026-12-13", goal: "" })).toEqual({ dates: "Siklus harus 1–60 hari." });
    expect(validateCycleDraft({ name: "S", start_date: "2026-12-01", end_date: "2027-01-30", goal: "" })).toEqual({ dates: "Siklus harus 1–60 hari." });
    expect(validateCycleDraft({ name: "S", start_date: "2026-12-01", end_date: "2027-01-29", goal: "x".repeat(501) })).toEqual({ goal: "Tujuan siklus maksimal 500 karakter." });
    expect(validateCycleDraft({ name: "S", start_date: "2026-12-01", end_date: "2027-01-29", goal: "" })).toEqual({});
  });
  test("api errors land on their field", () => {
    expect(cycleErrorText(new ApiError(409, "cycle_overlap", "Tanggal siklus bertumpuk dengan Sprint 12."))).toEqual({ dates: "Tanggal siklus bertumpuk dengan Sprint 12." });
    expect(cycleErrorText(new ApiError(422, "invalid_cycle", "Siklus harus 1–60 hari."))).toEqual({ dates: "Siklus harus 1–60 hari." });
    expect(cycleErrorText(new ApiError(422, "invalid_cycle_name", "Nama siklus 1–80 karakter."))).toEqual({ name: "Nama siklus 1–80 karakter." });
    expect(cycleErrorText(new ApiError(409, "project_archived", "Proyek ini diarsipkan."))).toEqual({ form: "Proyek ini diarsipkan." });
    // A project held by an import: definite (nothing saved), so its own message shows.
    expect(cycleErrorText(new ApiError(503, "project_busy", "Proyek sedang sibuk. Coba lagi sebentar."))).toEqual({ form: "Proyek sedang sibuk. Coba lagi sebentar." });
    expect(cycleErrorText(new ApiError(500, "internal", "x"))).toEqual({ form: "Gagal menyimpan siklus. Coba lagi." });
    expect(cycleErrorText(new ApiError(0, "timeout", "x"))).toEqual({ form: "Gagal menyimpan siklus. Coba lagi." });
    expect(cycleErrorText(new Error("boom"))).toEqual({ form: "Gagal menyimpan siklus. Coba lagi." });
  });
});
