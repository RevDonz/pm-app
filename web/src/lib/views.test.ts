import { describe, expect, test } from "vitest";
import { EMPTY_FILTER, filterFromSearch, type FilterSpecV1 } from "./filter";
import type { SavedView } from "./types";
import {
  allTasksSearch,
  filterBytes,
  isViewModified,
  layoutOf,
  MAX_VIEW_FILTER_BYTES,
  personalViewsKey,
  pruneRecent,
  resolveActiveView,
  sanitizeForSave,
  sortFromSearch,
  VIEW_DELETED_NOTICE,
  viewSpecForSave,
  viewToSearch,
  withUrlLessFields,
} from "./views";

const ME = "0190a000-0000-7000-8000-00000000000a";
const LABEL = "0190a000-0000-7000-8000-0000000000a1";
const GONE = "0190a000-0000-7000-8000-0000000000ff";

function view(over: Partial<SavedView> = {}): SavedView {
  return {
    id: "v1",
    project_id: "p1",
    scope: "personal",
    owner_user_id: ME,
    name: "Bug saya",
    filter: { v: 1, filters: { assignee_ids: ["me"], label_ids: [LABEL], type: ["bug"], priority: [], q: "login", due: { preset: "overdue" } } },
    layout: "list",
    sort: { key: "due", dir: "desc" },
    version: 1,
    created_at: "2026-12-11T00:00:00Z",
    updated_at: "2026-12-11T00:00:00Z",
    updated_by: null,
    ...over,
  };
}

describe("views", () => {
  test("viewToSearch sets sv, view and sort and keeps item", () => {
    const base = new URLSearchParams(`item=BIL-1&assignee=none&type=task&q=lama&view=board&sort=title`);
    const out = viewToSearch(view(), base);
    expect(out.get("sv")).toBe("v1");
    expect(out.get("view")).toBe("list");
    expect(out.get("sort")).toBe("-due");
    expect(out.get("item")).toBe("BIL-1");
    expect(out.get("assignee")).toBe("me");
    expect(out.get("label")).toBe(LABEL);
    expect(out.get("type")).toBe("bug");
    expect(out.get("q")).toBe("login");
    expect(out.get("due")).toBe("overdue");
    // A view without a sort drops the old one; the base is not changed.
    expect(viewToSearch(view({ sort: null, layout: "board" }), base).has("sort")).toBe(false);
    expect(viewToSearch(view({ sort: undefined }), base).has("sort")).toBe(false);
    expect(base.get("q")).toBe("lama");
    // A filter of another version (or garbage) applies as no filter, never throws.
    expect(filterFromSearch(viewToSearch(view({ filter: { v: 2 } }), new URLSearchParams()))).toEqual(EMPTY_FILTER);
    expect(sortFromSearch(viewToSearch(view(), new URLSearchParams()))).toEqual({ key: "due", dir: "desc" });
  });

  test("sortFromSearch reads sort=<key> (ascending) and sort=-<key>; unknown keys are no sort", () => {
    expect(sortFromSearch(new URLSearchParams("sort=title"))).toEqual({ key: "title", dir: "asc" });
    expect(sortFromSearch(new URLSearchParams("sort=-created_at"))).toEqual({ key: "created_at", dir: "desc" });
    expect(sortFromSearch(new URLSearchParams("sort=__proto__"))).toBeNull();
    expect(sortFromSearch(new URLSearchParams(""))).toBeNull();
  });

  test("layoutOf accepts the five values; 'timeline' and missing fall back to the default", () => {
    for (const l of ["board", "list", "spreadsheet", "calendar", "gantt"] as const) expect(layoutOf(new URLSearchParams(`view=${l}`), "board")).toBe(l);
    expect(layoutOf(new URLSearchParams("view=timeline"), "board")).toBe("board");
    expect(layoutOf(new URLSearchParams("view=timeline"), "list")).toBe("list");
    expect(layoutOf(new URLSearchParams(""), "list")).toBe("list");
  });

  test("isViewModified ignores cal= and gz=; a gantt view on view=board is modified", () => {
    const g = view({ layout: "gantt" });
    const applied = viewToSearch(g, new URLSearchParams());
    expect(applied.get("view")).toBe("gantt");
    expect(isViewModified(g, applied)).toBe(false);
    const moved = new URLSearchParams(applied);
    moved.set("cal", "2026-12");
    moved.set("gz", "month");
    expect(isViewModified(g, moved)).toBe(false);
    moved.set("view", "board");
    expect(isViewModified(g, moved)).toBe(true);
    const c = view({ layout: "calendar" });
    const cal = viewToSearch(c, new URLSearchParams("cal=2027-01"));
    expect(isViewModified(c, cal)).toBe(false);
    expect(isViewModified(c, new URLSearchParams(""), "board")).toBe(true);
  });

  test("isViewModified flips when filter, sort or Papan/Daftar change, and back when reverted", () => {
    const v = view();
    const applied = viewToSearch(v, new URLSearchParams("item=BIL-1"));
    expect(isViewModified(v, applied)).toBe(false);
    // The filter.
    const f = new URLSearchParams(applied);
    f.set("type", "bug,task");
    expect(isViewModified(v, f)).toBe(true);
    f.set("type", "bug");
    expect(isViewModified(v, f)).toBe(false);
    // The order inside a field does not matter.
    const o = new URLSearchParams(applied);
    o.set("assignee", "me");
    expect(isViewModified(v, o)).toBe(false);
    // The sort.
    const s = new URLSearchParams(applied);
    s.set("sort", "due");
    expect(isViewModified(v, s)).toBe(true);
    s.set("sort", "-due");
    expect(isViewModified(v, s)).toBe(false);
    s.delete("sort");
    expect(isViewModified(v, s)).toBe(true);
    // Papan/Daftar.
    const l = new URLSearchParams(applied);
    l.set("view", "board");
    expect(isViewModified(v, l)).toBe(true);
    l.set("view", "list");
    expect(isViewModified(v, l)).toBe(false);
    // Opening a task is not a change; a q stored with spaces matches the trimmed URL.
    const t = new URLSearchParams(applied);
    t.set("item", "BIL-9");
    expect(isViewModified(view({ filter: { v: 1, filters: { ...(v.filter as FilterSpecV1).filters, q: " login " } } }), t)).toBe(false);
  });

  test("a deleted view in use falls back to 'Semua task' with 'Tampilan ini sudah dihapus.'", () => {
    const shared = view({ id: "s1", scope: "shared", name: "Tim" });
    const mine = view();
    // Found among the shared or the personal views.
    expect(resolveActiveView("s1", [shared], [mine], true)).toEqual({ view: shared, missing: false });
    expect(resolveActiveView("v1", [shared], [mine], true)).toEqual({ view: mine, missing: false });
    // Not known yet while the personal views load (or failed to): wait, do not fall back.
    expect(resolveActiveView("v1", [shared], undefined, false)).toEqual({ view: null, missing: false });
    // Gone (deleted by someone else, or in another tab): fall back.
    expect(resolveActiveView("v1", [shared], [], true)).toEqual({ view: null, missing: true });
    expect(resolveActiveView(null, [shared], [mine], true)).toEqual({ view: null, missing: false });
    // A newer copy from a mutation's answer wins over the store until the echo catches up.
    const newer = { ...mine, version: 2, name: "Bug saya (baru)" };
    expect(resolveActiveView("v1", [shared], [mine], true, [newer]).view).toBe(newer);
    expect(resolveActiveView("v9", [shared], [mine], true, [{ ...mine, id: "v9" }]).missing).toBe(false);

    // "Semua task": no view, no filter, no sort; the layout and the open task stay.
    const cur = new URLSearchParams(`sv=v1&view=list&sort=-due&assignee=me&label=${LABEL}&q=x&due=overdue&item=BIL-1`);
    const back = allTasksSearch(cur);
    expect([...back.keys()].sort()).toEqual(["item", "view"]);
    expect(filterFromSearch(back)).toEqual(EMPTY_FILTER);
    expect(VIEW_DELETED_NOTICE).toBe("Tampilan ini sudah dihapus.");
  });

  test("sanitizeForSave strips what the api would refuse: unknown or non-canonical ids, 'saya', uppercase uuids", () => {
    const spec: FilterSpecV1 = {
      v: 1,
      filters: {
        assignee_ids: ["me", "none", "saya", ME.toUpperCase(), ME],
        label_ids: [LABEL, GONE, LABEL.toUpperCase()],
        type: ["bug"],
        priority: [],
        q: "  login  ",
        status_ids: ["s-gone"],
        cycle_ids: ["current", "none", "c-gone"],
        module_ids: ["none", "m1"],
      },
    };
    const known = { members: new Set([ME]), labels: new Set([LABEL]), statuses: new Set<string>(), cycles: new Set<string>(), modules: new Set(["m1"]) };
    const { spec: out, dropped } = sanitizeForSave(spec, known);
    expect(out.filters).toEqual({
      assignee_ids: ["me", "none", ME],
      label_ids: [LABEL],
      type: ["bug"],
      priority: [],
      q: "login",
      cycle_ids: ["current", "none"],
      module_ids: ["none", "m1"],
    });
    expect(dropped).toBe(6);
    expect(filterBytes(out)).toBeLessThan(MAX_VIEW_FILTER_BYTES);
  });

  test("pruneRecent drops this tab's answers once the store or the personal query holds them, so a later delete is seen", () => {
    const mine = view({ id: "p1", version: 2 });
    const team = view({ id: "s1", scope: "shared", version: 1 });
    // Not held yet (the echo or the refetch has not arrived): kept.
    expect(pruneRecent([mine, team], [], [])).toEqual([mine, team]);
    // Held at an older version: kept (it is newer).
    expect(pruneRecent([mine], [], [{ ...mine, version: 1 }])).toEqual([mine]);
    // Held at the same version or newer: dropped.
    expect(pruneRecent([mine, team], [team], [mine])).toEqual([]);
    expect(pruneRecent([team], [{ ...team, version: 3 }], undefined)).toEqual([]);
    // After that, the view deleted elsewhere is gone from every source: missing.
    const left = pruneRecent([team], [team], []);
    expect(resolveActiveView("s1", [], [], true, left)).toEqual({ view: null, missing: true });
  });

  test("isViewModified: repeats in a stored list, URL-less fields (intake_states) and a URL without view= are not changes", () => {
    const base = (view().filter as FilterSpecV1).filters;
    const dup = view({ layout: "board", sort: null, filter: { v: 1, filters: { ...base, type: ["bug", "bug"], intake_states: ["pending"] } } });
    const url = viewToSearch(dup, new URLSearchParams());
    expect(isViewModified(dup, url)).toBe(false);
    // A hand-made link: sv and the filter, no view= (the page's default layout).
    const bare = new URLSearchParams(url);
    bare.delete("view");
    expect(isViewModified(dup, bare, "board")).toBe(false);
    expect(isViewModified(dup, bare, "list")).toBe(true);
  });

  test("saving keeps the fields the URL cannot carry; the share copy comes from the view itself", () => {
    const base = (view().filter as FilterSpecV1).filters;
    const v = view({ filter: { v: 1, filters: { ...base, intake_states: ["pending", "bogus"] } } });
    expect(withUrlLessFields(filterFromSearch(viewToSearch(v, new URLSearchParams())), v).filters.intake_states).toEqual(["pending", "bogus"]);
    expect(withUrlLessFields(EMPTY_FILTER, null)).toBe(EMPTY_FILTER);
    const known = { members: new Set([ME]), labels: new Set([LABEL]), statuses: new Set<string>(), cycles: new Set<string>(), modules: new Set<string>() };
    const { spec, dropped } = sanitizeForSave(viewSpecForSave(v), known);
    expect(spec.filters.intake_states).toEqual(["pending"]);
    expect(spec.filters.type).toEqual(["bug"]);
    expect(dropped).toBe(1);
  });

  test("filterBytes counts < > & and U+2028/2029 as Go's 6-byte escapes", () => {
    const spec = (q: string): FilterSpecV1 => ({ v: 1, filters: { ...EMPTY_FILTER.filters, q } });
    const plain = filterBytes(spec(""));
    expect(filterBytes(spec("a"))).toBe(plain + 1);
    expect(filterBytes(spec("<>&"))).toBe(plain + 18);
    expect(filterBytes(spec("\u2028\u2029"))).toBe(plain + 12);
  });

  test("personal views are cached per user", () => {
    expect(personalViewsKey("p1", ME)).toEqual(["views", "p1", ME, "personal"]);
  });
});
