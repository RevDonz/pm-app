import { describe, expect, test } from "vitest";
import {
  activeFilterCount,
  EMPTY_FILTER,
  filterFromSearch,
  filterItems,
  filterToSearch,
  isFilterActive,
  matches,
  nextFilterSearch,
  sameEntries,
  searchString,
  toggled,
  toggleField,
  type FilterSpecV1,
} from "./filter";
import type { Item, ItemType, Priority } from "./types";

const ME = "0190a000-0000-7000-8000-00000000000a";
const OTHER = "0190a000-0000-7000-8000-00000000000b";
const LABEL_A = "0190a000-0000-7000-8000-0000000000a1";
const LABEL_B = "0190a000-0000-7000-8000-0000000000b1";
const ctx = { meId: ME };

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
    requester: null,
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
    expect(s.filters.q).toHaveLength(5000);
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
    const out = filterItems(items, s, { meId: members[0] });
    const ms = performance.now() - t0;
    console.info(`filter 1,200 items (every field set): ${ms.toFixed(2)} ms, ${out.size} matched`);
    expect(ms).toBeLessThan(100);
    expect(out.size).toBeGreaterThan(0);
    for (const it of out.values()) expect(matches(it, s, { meId: members[0] })).toBe(true);
    // Without a filter the same Map comes back (no copy, memo-friendly).
    expect(filterItems(items, EMPTY_FILTER, { meId: members[0] })).toBe(items);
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
});
