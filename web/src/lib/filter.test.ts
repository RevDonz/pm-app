import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
// The jsdom environment replaces the global URL; readFileSync needs Node's.
import { URL } from "node:url";
import {
  activeFilterCount,
  filterChips,
  normalizeFilter,
  removeChip,
  runningCycleId,
  sameFilterIgnoringOrder,
  EMPTY_FILTER,
  filterFromSearch,
  filterItems,
  filterToSearch,
  isFilterActive,
  matches,
  nextFilterSearch,
  sameEntries,
  sameFilter,
  searchString,
  toggled,
  toggleField,
  type ChipLookup,
  type FilterSpecV1,
  type MatchCtx,
} from "./filter";
import type { Cycle, Item, ItemType, Priority, StatusCategory } from "./types";

const ME = "0190a000-0000-7000-8000-00000000000a";
const OTHER = "0190a000-0000-7000-8000-00000000000b";
const LABEL_A = "0190a000-0000-7000-8000-0000000000a1";
const LABEL_B = "0190a000-0000-7000-8000-0000000000b1";
const ctx: MatchCtx = { meId: ME, today: "2026-12-16", currentCycleId: null, category: new Map() };

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1",
    project_id: "p1",
    number: 142,
    key: "BIL-142",
    type: "task",
    title: "Perbaiki login",
    status_id: "s1",
    priority: "none",
    sort_key: "a0",
    due_date: null,
    assignee_ids: [],
    label_ids: [],
    created_by: ME,
    requester: null, requesters: [],
    bug: null,
    version: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}

function spec(f: Partial<FilterSpecV1["filters"]>): FilterSpecV1 {
  return { v: 1, filters: { ...EMPTY_FILTER.filters, ...f } };
}

describe("filter", () => {
  test("matches: AND across fields, OR within a field, empty spec matches all", () => {
    const bugHigh = item({ type: "bug", priority: "high", label_ids: [LABEL_A] });
    expect(matches(bugHigh, EMPTY_FILTER, ctx)).toBe(true);
    expect(matches(item(), EMPTY_FILTER, ctx)).toBe(true);
    // OR within a field.
    expect(matches(bugHigh, spec({ type: ["feature", "bug"] }), ctx)).toBe(true);
    expect(matches(bugHigh, spec({ priority: ["low", "urgent"] }), ctx)).toBe(false);
    expect(matches(bugHigh, spec({ label_ids: [LABEL_B, LABEL_A] }), ctx)).toBe(true);
    expect(matches(bugHigh, spec({ label_ids: [LABEL_B] }), ctx)).toBe(false);
    // AND across fields.
    expect(matches(bugHigh, spec({ type: ["bug"], priority: ["high", "urgent"], label_ids: [LABEL_A] }), ctx)).toBe(true);
    expect(matches(bugHigh, spec({ type: ["bug"], priority: ["urgent"] }), ctx)).toBe(false);
    expect(matches(bugHigh, spec({ type: ["bug"], q: "tidak ada" }), ctx)).toBe(false);
    // Activity counters.
    expect(isFilterActive(EMPTY_FILTER)).toBe(false);
    expect(isFilterActive(spec({ q: "   " }))).toBe(false);
    expect(activeFilterCount(EMPTY_FILTER)).toBe(0);
    expect(activeFilterCount(spec({ type: ["bug", "task"], priority: ["high"], q: "x" }))).toBe(3);
    expect(isFilterActive(spec({ label_ids: [LABEL_A] }))).toBe(true);
  });

  test("matches: 'me' and 'none' assignees", () => {
    const mine = item({ assignee_ids: [OTHER, ME] });
    const theirs = item({ assignee_ids: [OTHER] });
    const nobody = item({ assignee_ids: [] });
    expect(matches(mine, spec({ assignee_ids: ["me"] }), ctx)).toBe(true);
    expect(matches(theirs, spec({ assignee_ids: ["me"] }), ctx)).toBe(false);
    expect(matches(nobody, spec({ assignee_ids: ["me"] }), ctx)).toBe(false);
    expect(matches(nobody, spec({ assignee_ids: ["none"] }), ctx)).toBe(true);
    expect(matches(theirs, spec({ assignee_ids: ["none"] }), ctx)).toBe(false);
    expect(matches(theirs, spec({ assignee_ids: ["me", OTHER] }), ctx)).toBe(true);
    expect(matches(nobody, spec({ assignee_ids: ["me", "none"] }), ctx)).toBe(true);
    // Another user's own id works like any member id.
    expect(matches(mine, spec({ assignee_ids: [ME] }), ctx)).toBe(true);
  });

  test("matches: q finds BIL-142 by '142', 'bil-142' and by title, case-insensitive", () => {
    const it = item();
    for (const q of ["142", "bil-142", "BIL-142", " Bil-14 ", "LOGIN", "perbaiki", "  baiki LOG  "]) {
      expect(matches(it, spec({ q }), ctx), q).toBe(true);
    }
    // Key and title are matched separately, not as one string.
    expect(matches(it, spec({ q: "142 perbaiki" }), ctx)).toBe(false);
    expect(matches(it, spec({ q: "143" }), ctx)).toBe(false);
    expect(matches(it, spec({ q: "logout" }), ctx)).toBe(false);
    expect(matches(it, spec({ q: "   " }), ctx)).toBe(true);
  });

  test("URL round trip: ?assignee=me,<uuid>&label=<id>&type=bug&priority=high,urgent&q=login keeps view and item", () => {
    const params = new URLSearchParams(`?view=list&assignee=me,${OTHER}&label=${LABEL_A}&type=bug&priority=high,urgent&q=login&item=BIL-1`);
    const s = filterFromSearch(params);
    expect(s).toEqual({
      v: 1,
      filters: { assignee_ids: ["me", OTHER], label_ids: [LABEL_A], type: ["bug"], priority: ["high", "urgent"], q: "login" },
    });
    const back = filterToSearch(s, new URLSearchParams("view=list&item=BIL-1&assignee=none"));
    expect(back.get("view")).toBe("list");
    expect(back.get("item")).toBe("BIL-1");
    expect(filterFromSearch(back)).toEqual(s);
    // Readable: commas stay commas.
    expect(searchString(back)).toContain(`assignee=me,${OTHER}`);
    expect(searchString(back)).toContain("priority=high,urgent");
    // Clearing removes only the filter params.
    const cleared = filterToSearch(EMPTY_FILTER, back);
    expect([...cleared.keys()].sort()).toEqual(["item", "view"]);
    expect(filterFromSearch(new URLSearchParams())).toEqual(EMPTY_FILTER);
    // q is written trimmed; a blank q is not written at all.
    expect(filterToSearch({ v: 1, filters: { ...EMPTY_FILTER.filters, q: "  login " } }, new URLSearchParams()).get("q")).toBe("login");
    expect(filterToSearch({ v: 1, filters: { ...EMPTY_FILTER.filters, q: "   " } }, new URLSearchParams()).has("q")).toBe(false);
    // The base is not mutated.
    const base = new URLSearchParams("view=board");
    filterToSearch(s, base);
    expect(base.toString()).toBe("view=board");
  });

  test("unknown type/priority values in the URL are dropped", () => {
    const s = filterFromSearch(new URLSearchParams("type=bug,epic,,BUG&priority=urgent,sangat,high,urgent&assignee=,me,&label="));
    expect(s.filters.type).toEqual(["bug"]);
    expect(s.filters.priority).toEqual(["urgent", "high"]);
    expect(s.filters.assignee_ids).toEqual(["me"]);
    expect(s.filters.label_ids).toEqual([]);
  });

  test("hostile URL params never throw and give a sane spec", () => {
    const long = Array.from({ length: 5000 }, (_, i) => `id${i % 50}`).join(",");
    const params = new URLSearchParams(
      `type=__proto__,constructor,toString,bug&priority=__proto__,hasOwnProperty,low&assignee=${long}&assignee=me&label=${"x".repeat(10000)}&q=${"a".repeat(5000)}`,
    );
    const s = filterFromSearch(params);
    expect(s.filters.type).toEqual(["bug"]);
    expect(s.filters.priority).toEqual(["low"]);
    expect(s.filters.assignee_ids).toHaveLength(51); // 50 distinct ids + "me": repeats collapse
    expect(s.filters.label_ids).toEqual(["x".repeat(10000)]);
    expect(s.filters.q).toHaveLength(200); // capped like the api (ruling F33)
    expect(Object.getPrototypeOf(s.filters)).toBe(Object.prototype);
    expect(() => matches(item(), s, ctx)).not.toThrow();
    expect(() => filterToSearch(s, params)).not.toThrow();
  });

  test("sameEntries: same ids and the same item objects in the same order", () => {
    const a = item({ id: "a" });
    const b = item({ id: "b" });
    expect(sameEntries(new Map([["a", a], ["b", b]]), new Map([["a", a], ["b", b]]))).toBe(true);
    expect(sameEntries(new Map([["a", a]]), new Map([["a", { ...a }]]))).toBe(false);
    expect(sameEntries(new Map([["a", a], ["b", b]]), new Map([["b", b], ["a", a]]))).toBe(false);
    expect(sameEntries(new Map([["a", a]]), new Map([["a", a], ["b", b]]))).toBe(false);
  });

  test("1,200 synthetic items filter in under 100 ms", () => {
    const types: ItemType[] = ["task", "bug", "feature"];
    const prios: Priority[] = ["none", "low", "medium", "high", "urgent"];
    const members = Array.from({ length: 12 }, (_, i) => `0190a000-0000-7000-8000-${String(i).padStart(12, "0")}`);
    const labels = Array.from({ length: 10 }, (_, i) => `0190a000-0000-7000-8001-${String(i).padStart(12, "0")}`);
    const items = new Map<string, Item>();
    for (let n = 1; n <= 1200; n++) {
      const it = item({
        id: `id-${n}`,
        number: n,
        key: `BIL-${n}`,
        title: `Task sintetis nomor ${n} untuk modul ${n % 7 === 0 ? "login" : "laporan"}`,
        type: types[n % 3],
        priority: prios[n % 5],
        assignee_ids: n % 4 === 0 ? [] : [members[n % 12], members[(n + 5) % 12]],
        label_ids: [labels[n % 10], labels[(n * 3) % 10]],
      });
      items.set(it.id, it);
    }
    const s = spec({
      assignee_ids: ["me", "none", members[1], members[2]],
      label_ids: [labels[1], labels[3], labels[5]],
      type: ["bug", "feature"],
      priority: ["high", "urgent", "medium"],
      q: "LOGIN",
    });
    const t0 = performance.now();
    const big: MatchCtx = { ...ctx, meId: members[0] };
    const out = filterItems(items, s, big);
    const ms = performance.now() - t0;
    console.info(`filter 1,200 items (every field set): ${ms.toFixed(2)} ms, ${out.size} matched`);
    expect(ms).toBeLessThan(100);
    expect(out.size).toBeGreaterThan(0);
    for (const it of out.values()) expect(matches(it, s, big)).toBe(true);
    // Without a filter the same Map comes back (no copy, memo-friendly).
    expect(filterItems(items, EMPTY_FILTER, big)).toBe(items);
  });

  test("nextFilterSearch: a change composes on the filter the URL holds now, not on what a bar rendered", () => {
    // The bar rendered "assignee=me" and wrote a label; the echo has not reached it yet when a keystroke follows.
    let url = new URLSearchParams("view=list&assignee=me");
    url = nextFilterSearch(url, (latest) => ({ v: 1, filters: toggleField(latest.filters, "label_ids", "lab-1", true) }));
    url = nextFilterSearch(url, (latest) => ({ v: 1, filters: { ...latest.filters, q: "alpha" } }));
    expect(searchString(url)).toBe("view=list&assignee=me&label=lab-1&q=alpha");
    // A second tick of the same field, also built before any re-render, keeps the first.
    url = nextFilterSearch(url, (latest) => ({ v: 1, filters: toggleField(latest.filters, "label_ids", "lab-2", true) }));
    expect(url.get("label")).toBe("lab-1,lab-2");
    // A whole filter (Hapus filter) still replaces every field and keeps the other params.
    expect(searchString(nextFilterSearch(url, EMPTY_FILTER))).toBe("view=list");
  });

  test("toggled / toggleField: tick appends once, untick removes, order kept", () => {
    expect(toggled(["a", "b"], "c", true)).toEqual(["a", "b", "c"]);
    expect(toggled(["a", "b"], "a", true)).toEqual(["a", "b"]);
    expect(toggled(["a", "b", "c"], "b", false)).toEqual(["a", "c"]);
    expect(toggled([], "x", false)).toEqual([]);
    const f = spec({ type: ["bug"], q: "x" }).filters;
    expect(toggleField(f, "type", "task", true)).toEqual({ ...f, type: ["bug", "task"] });
    expect(f.type).toEqual(["bug"]); // not mutated
  });

  test("parity: every case in api/internal/filter/testdata/cases.json gives `want` (≥ 60 cases)", () => {
    interface Vector {
      name: string;
      item: Item;
      spec: unknown;
      ctx: { me_id: string; today: string; current_cycle_id: string | null; category: Record<string, StatusCategory> };
      want: boolean;
    }
    // A variable, not a literal: Vite rewrites new URL("literal", import.meta.url) into a dev-server URL.
    const vectors = "../../../api/internal/filter/testdata/cases.json";
    const file = new URL(vectors, import.meta.url);
    const cases = JSON.parse(readFileSync(file, "utf8")) as Vector[];
    expect(cases.length).toBeGreaterThanOrEqual(60);
    const failed: string[] = [];
    for (const c of cases) {
      const s = normalizeFilter(c.spec);
      expect(s, c.name).not.toBeNull();
      const mc: MatchCtx = {
        meId: c.ctx.me_id,
        today: c.ctx.today,
        currentCycleId: c.ctx.current_cycle_id,
        category: new Map(Object.entries(c.ctx.category)),
      };
      if (matches(c.item, s!, mc) !== c.want) failed.push(c.name);
    }
    expect(failed).toEqual([]);
  });

  test("URL round trip keeps due=2026-12-01..2026-12-31, cycle=current,<uuid>,none, requester=with and the 1.1 params", () => {
    const CYCLE = "0190a000-0000-7000-8000-000000000201";
    const STATUS = "0190a000-0000-7000-8000-000000000102";
    const MODULE = "0190a000-0000-7000-8000-000000000301";
    const qs =
      `view=list&assignee=me&label=${LABEL_A}&type=bug&priority=high,urgent&q=login` +
      `&status=${STATUS}&category=started,done&cycle=current,${CYCLE},none&module=${MODULE},none` +
      `&due=2026-12-01..2026-12-31&start=this_week&requester=with&item=BIL-1`;
    const s = filterFromSearch(new URLSearchParams(qs));
    expect(s).toEqual({
      v: 1,
      filters: {
        assignee_ids: ["me"],
        label_ids: [LABEL_A],
        type: ["bug"],
        priority: ["high", "urgent"],
        q: "login",
        status_ids: [STATUS],
        categories: ["started", "done"],
        cycle_ids: ["current", CYCLE, "none"],
        module_ids: [MODULE, "none"],
        due: { from: "2026-12-01", to: "2026-12-31" },
        start: { preset: "this_week" },
        requester: "with",
      },
    });
    const back = filterToSearch(s, new URLSearchParams("view=list&item=BIL-1"));
    expect(filterFromSearch(back)).toEqual(s);
    expect(back.get("view")).toBe("list");
    expect(back.get("item")).toBe("BIL-1");
    const text = searchString(back);
    expect(text).toContain("due=2026-12-01..2026-12-31");
    expect(text).toContain(`cycle=current,${CYCLE},none`);
    expect(text).toContain("requester=with");
    // One-sided ranges and every preset survive too.
    for (const due of ["overdue", "today", "this_week", "none", "2026-12-01..", "..2026-12-31"]) {
      expect(filterFromSearch(filterToSearch(filterFromSearch(new URLSearchParams(`due=${due}`)), new URLSearchParams())).filters.due, due).toEqual(
        filterFromSearch(new URLSearchParams(`due=${due}`)).filters.due,
      );
      expect(filterToSearch(filterFromSearch(new URLSearchParams(`due=${due}`)), new URLSearchParams()).get("due")).toBe(due);
    }
    // Only valid forms come out of the URL (the api's Parse would reject the others).
    const bad = filterFromSearch(
      new URLSearchParams("due=yesterday&start=overdue&requester=maybe&category=finished,review&cycle=,&due=2026-12-31..2026-12-01"),
    ).filters;
    expect(bad.due).toBeUndefined();
    expect(bad.start).toBeUndefined();
    expect(bad.requester).toBeUndefined();
    expect(bad.categories).toEqual(["review"]);
    expect(bad.cycle_ids).toBeUndefined();
    expect(filterFromSearch(new URLSearchParams("due=2026-02-30..")).filters.due).toBeUndefined();
    expect(filterFromSearch(new URLSearchParams("due=2026-12-31..2026-12-01")).filters.due).toBeUndefined();
    // Start ranges, start=none and requester=without round-trip too.
    for (const qs2 of ["start=2026-12-01..2026-12-15", "start=..2026-12-15", "start=2026-12-01..", "start=none", "requester=without", "start=today&requester=with"]) {
      const s2 = filterFromSearch(new URLSearchParams(qs2));
      expect(searchString(filterToSearch(s2, new URLSearchParams())), qs2).toBe(qs2);
      expect(filterFromSearch(filterToSearch(s2, new URLSearchParams())), qs2).toEqual(s2);
    }
    expect(filterFromSearch(new URLSearchParams("start=none")).filters.start).toEqual({ preset: "none" });
    expect(filterFromSearch(new URLSearchParams("requester=without")).filters.requester).toBe("without");
    expect(filterFromSearch(new URLSearchParams("start=2026-12-01..2026-12-15")).filters.start).toEqual({ from: "2026-12-01", to: "2026-12-15" });
    // Clearing removes every filter param, the new ones too.
    expect([...filterToSearch(EMPTY_FILTER, back).keys()].sort()).toEqual(["item", "view"]);
  });

  test("caps: every list keeps at most 100 entries and q at most 200 characters (code points)", () => {
    const ids = Array.from({ length: 150 }, (_, i) => `id-${i}`).join(",");
    const s = filterFromSearch(new URLSearchParams(`status=${ids}&module=${ids}&q=${"é".repeat(150)}${"😀".repeat(100)}`)).filters;
    expect(s.status_ids).toHaveLength(100);
    expect(s.module_ids).toHaveLength(100);
    expect([...s.q]).toHaveLength(200);
    expect(s.q.endsWith("😀")).toBe(true); // no half surrogate pair
  });

  test("a deleted label id shows as the chip 'Label terhapus' and can be removed", () => {
    const GONE = "0190a000-0000-7000-8000-0000000000ff";
    const lookup: ChipLookup = {
      members: new Map([[OTHER, "Sari"]]),
      labels: new Map([[LABEL_A, "Pembayaran"]]),
      statuses: new Map([["s-1", "In Progress"]]),
      cycles: new Map([["c-1", "Sprint 12"]]),
      modules: new Map(),
    };
    const s = spec({
      label_ids: [LABEL_A, GONE],
      assignee_ids: ["me", OTHER],
      status_ids: ["s-1", "s-gone"],
      cycle_ids: ["current", "c-gone", "none"],
      module_ids: ["m-gone", "none"],
      due: { preset: "overdue" },
      start: { from: "2026-12-01", to: "2026-12-31" },
      requester: "without",
    });
    const chips = filterChips(s, lookup);
    const labels = chips.map((c) => c.label);
    expect(labels).toEqual([
      "Penerima: Saya",
      "Penerima: Sari",
      "Label: Pembayaran",
      "Label terhapus",
      "Status: In Progress",
      "Status terhapus",
      "Siklus berjalan",
      "Siklus terhapus",
      "Tanpa siklus",
      "Modul terhapus",
      "Tanpa modul",
      "Tenggat: Terlambat",
      "Tanggal mulai: 1 Des – 31 Des 2026",
      "Tanpa pemohon",
    ]);
    const gone = chips.find((c) => c.label === "Label terhapus")!;
    expect(gone.deleted).toBe(true);
    expect(chips.filter((c) => c.deleted).map((c) => c.label)).toEqual(["Label terhapus", "Status terhapus", "Siklus terhapus", "Modul terhapus"]);
    const after = removeChip(s.filters, gone);
    expect(after.label_ids).toEqual([LABEL_A]);
    expect(filterChips({ v: 1, filters: after }, lookup).some((c) => c.label === "Label terhapus")).toBe(false);
    // Removing the last value of a Fase 2 field drops the key; a date or requester chip drops its field.
    expect(removeChip(spec({ module_ids: ["m-gone"] }).filters, { field: "module_ids", value: "m-gone" })).not.toHaveProperty("module_ids");
    expect(removeChip(s.filters, chips.find((c) => c.field === "due")!)).not.toHaveProperty("due");
    expect(removeChip(s.filters, chips.find((c) => c.field === "requester")!)).not.toHaveProperty("requester");
    // "none" presets and the requester name their field already: no prefix.
    expect(filterChips(spec({ due: { preset: "none" }, start: { preset: "none" }, requester: "with" }), lookup).map((c) => c.label)).toEqual([
      "Tanpa tenggat",
      "Tanpa tanggal mulai",
      "Ada pemohon",
    ]);
  });

  test("activeFilterCount / sameFilter cover the Fase 2 fields; intake_states is not a board filter", () => {
    expect(activeFilterCount(spec({ status_ids: ["s"], cycle_ids: ["current"], due: { preset: "today" }, start: { from: "2026-12-01" }, requester: "with" }))).toBe(5);
    expect(activeFilterCount(spec({ module_ids: [], due: {}, categories: ["done"] }))).toBe(1);
    expect(activeFilterCount(spec({ intake_states: ["pending"] }))).toBe(0);
    expect(sameFilter(spec({ due: { preset: "today" } }), spec({ due: { preset: "today" } }))).toBe(true);
    expect(sameFilter(spec({ due: { preset: "today" } }), spec({ due: { preset: "none" } }))).toBe(false);
    expect(sameFilter(spec({ module_ids: [] }), EMPTY_FILTER)).toBe(true);
    expect(sameFilter(spec({ requester: "with" }), EMPTY_FILTER)).toBe(false);
    expect(sameFilterIgnoringOrder(spec({ type: ["bug", "task"] }), spec({ type: ["task", "bug"] }))).toBe(true);
    expect(sameFilter(spec({ type: ["bug", "task"] }), spec({ type: ["task", "bug"] }))).toBe(false);
    expect(sameFilterIgnoringOrder(spec({ type: ["bug"] }), spec({ type: ["task", "bug"] }))).toBe(false);
    // toggleField on a Fase 2 field: the key goes away with its last value.
    const on = toggleField(EMPTY_FILTER.filters, "cycle_ids", "current", true);
    expect(on.cycle_ids).toEqual(["current"]);
    expect(toggleField(on, "cycle_ids", "current", false)).not.toHaveProperty("cycle_ids");
    // An intake tab filters even with no other field set (filterItems does not shortcut).
    const intake = item({ id: "in", intake_state: "pending" });
    const board = item({ id: "b" });
    const all = new Map([["in", intake], ["b", board]]);
    expect([...filterItems(all, spec({ intake_states: ["pending"] }), ctx).keys()]).toEqual(["in"]);
  });

  test("runningCycleId: the cycle whose WIB dates hold today, else null", () => {
    const c = (id: string, start_date: string, end_date: string): Cycle => ({
      id,
      project_id: "p",
      name: id,
      goal: null,
      start_date,
      end_date,
      version: 1,
      created_at: "2026-12-01T00:00:00Z",
    });
    const cycles = [c("past", "2026-11-01", "2026-11-14"), c("now", "2026-12-14", "2026-12-27"), c("next", "2026-12-28", "2027-01-10")];
    expect(runningCycleId(cycles, "2026-12-16")).toBe("now");
    expect(runningCycleId(cycles, "2026-12-14")).toBe("now");
    expect(runningCycleId(cycles, "2026-12-27")).toBe("now");
    expect(runningCycleId(cycles, "2026-11-20")).toBeNull();
  });
});
