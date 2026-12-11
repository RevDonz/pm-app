// Board and List filter, format v1 (spec §5.7). Fase 2 saved Views store this
// exact shape; later fields are added without changing what v1 means.

import type { Item, ItemType, Priority } from "./types";

export interface FilterSpecV1 {
  v: 1;
  filters: {
    /** Member ids, plus "me" (the signed-in user) and "none" (no assignee). */
    assignee_ids: string[];
    label_ids: string[];
    type: ItemType[];
    priority: Priority[];
    /** Free text, matched trimmed and case-insensitively against the key and the title. */
    q: string;
  };
}

export const EMPTY_FILTER: FilterSpecV1 = Object.freeze({
  v: 1,
  filters: Object.freeze({ assignee_ids: [], label_ids: [], type: [], priority: [], q: "" }),
}) as FilterSpecV1;

export const ASSIGNEE_ME = "me";
export const ASSIGNEE_NONE = "none";

export const FILTER_TYPES: readonly ItemType[] = ["task", "bug", "feature"];
export const FILTER_PRIORITIES: readonly Priority[] = ["urgent", "high", "medium", "low", "none"];

export interface MatchCtx {
  meId: string;
}

/** True when the item passes every non-empty field (AND), each field matching any of its values (OR). */
export function matches(item: Item, spec: FilterSpecV1, ctx: MatchCtx): boolean {
  const f = spec.filters;
  if (f.type.length && !f.type.includes(item.type)) return false;
  if (f.priority.length && !f.priority.includes(item.priority)) return false;
  if (f.label_ids.length && !item.label_ids.some((id) => f.label_ids.includes(id))) return false;
  if (f.assignee_ids.length) {
    const hit = f.assignee_ids.some((a) =>
      a === ASSIGNEE_NONE ? item.assignee_ids.length === 0 : item.assignee_ids.includes(a === ASSIGNEE_ME ? ctx.meId : a),
    );
    if (!hit) return false;
  }
  const q = f.q.trim().toLowerCase();
  if (q && !item.key.toLowerCase().includes(q) && !item.title.toLowerCase().includes(q)) return false;
  return true;
}

export function isFilterActive(spec: FilterSpecV1): boolean {
  return activeFilterCount(spec) > 0;
}

/** Non-empty fields; the text box counts as one. */
export function activeFilterCount(spec: FilterSpecV1): number {
  const f = spec.filters;
  return (
    (f.assignee_ids.length ? 1 : 0) +
    (f.label_ids.length ? 1 : 0) +
    (f.type.length ? 1 : 0) +
    (f.priority.length ? 1 : 0) +
    (f.q.trim() ? 1 : 0)
  );
}

/** The items that match, as a Map in the same order. Without a filter the same Map comes back. */
export function filterItems(items: Map<string, Item>, spec: FilterSpecV1, ctx: MatchCtx): Map<string, Item> {
  if (!isFilterActive(spec)) return items;
  const out = new Map<string, Item>();
  for (const [id, it] of items) if (matches(it, spec, ctx)) out.set(id, it);
  return out;
}

/**
 * Same ids pointing at the same item objects, in the same order. Lets the page
 * keep the previous filtered Map when a keystroke does not change the result,
 * so the board's columns and cards do not re-render.
 */
export function sameEntries(a: Map<string, Item>, b: Map<string, Item>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const ib = b.entries();
  for (const [id, it] of a) {
    const next = ib.next().value as [string, Item];
    if (next[0] !== id || next[1] !== it) return false;
  }
  return true;
}

// --- URL ---------------------------------------------------------------------

const PARAM = { assignee: "assignee", label: "label", type: "type", priority: "priority", q: "q" } as const;

function list(params: URLSearchParams, name: string): string[] {
  const out: string[] = [];
  for (const raw of params.getAll(name)) {
    for (const v of raw.split(",")) {
      const t = v.trim();
      if (t && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

function only<T extends string>(values: string[], allowed: readonly T[]): T[] {
  return values.filter((v): v is T => (allowed as readonly string[]).includes(v));
}

/** `?assignee=me,<uuid>&label=<id>&type=bug&priority=high,urgent&q=login` → spec. Unknown types and priorities are dropped. */
export function filterFromSearch(params: URLSearchParams): FilterSpecV1 {
  return {
    v: 1,
    filters: {
      assignee_ids: list(params, PARAM.assignee),
      label_ids: list(params, PARAM.label),
      type: only(list(params, PARAM.type), FILTER_TYPES),
      priority: only(list(params, PARAM.priority), FILTER_PRIORITIES),
      q: params.get(PARAM.q) ?? "",
    },
  };
}

/** A copy of `base` with the filter params replaced by `spec`'s (q trimmed); other params (view, item) are kept. */
export function filterToSearch(spec: FilterSpecV1, base: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(base);
  const f = spec.filters;
  const set = (name: string, values: string[]) => {
    if (values.length) out.set(name, values.join(","));
    else out.delete(name);
  };
  set(PARAM.assignee, f.assignee_ids);
  set(PARAM.label, f.label_ids);
  set(PARAM.type, f.type);
  set(PARAM.priority, f.priority);
  const q = f.q.trim();
  if (q) out.set(PARAM.q, q);
  else out.delete(PARAM.q);
  return out;
}

/** `params.toString()` with commas left readable (`priority=high,urgent`). */
export function searchString(params: URLSearchParams): string {
  return params.toString().replace(/%2C/gi, ",");
}

/** Same filter? (Order inside a field does not matter for the result, but it does for the URL, so compare as written.) */
export function sameFilter(a: FilterSpecV1, b: FilterSpecV1): boolean {
  const x = a.filters;
  const y = b.filters;
  const eq = (p: readonly string[], q: readonly string[]) => p.length === q.length && p.every((v, i) => v === q[i]);
  return eq(x.assignee_ids, y.assignee_ids) && eq(x.label_ids, y.label_ids) && eq(x.type, y.type) && eq(x.priority, y.priority) && x.q === y.q;
}
