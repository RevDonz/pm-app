import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CAPPED_COLUMN_PAGE, OPEN_COLUMN_PAGE } from "@/lib/board";
import type { Item } from "@/lib/types";
import { useColumnPages } from "./useColumnPages";
import { TEMP_PREFIX } from "./useCreateItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

type Pages = ReturnType<typeof useColumnPages>;
const seen: { pages?: Pages } = {};
function Probe({ filterKey, byStatus }: { filterKey: string; byStatus: Map<string, Item[]> }) {
  const p = useColumnPages(filterKey);
  p.pinTemps(byStatus, (id) => (id === "done" ? "done" : "unstarted"));
  useEffect(() => {
    seen.pages = p;
  });
  return null;
}
const render = (filterKey: string, byStatus = new Map<string, Item[]>()) => act(() => root.render(<Probe filterKey={filterKey} byStatus={byStatus} />));
const card = (id: string, status_id = "todo", sort_key = id) => ({ id, status_id, sort_key }) as Item;

test("useColumnPages: pages per category, a page more on demand, pins; a filter change starts every column over", () => {
  render("a");
  expect(seen.pages!.limitOf("todo", "unstarted")).toBe(OPEN_COLUMN_PAGE);
  expect(seen.pages!.limitOf("done", "done")).toBe(CAPPED_COLUMN_PAGE);
  act(() => seen.pages!.showMore("todo", "unstarted"));
  act(() => seen.pages!.showMore("done", "done"));
  act(() => seen.pages!.pin("i9"));
  expect(seen.pages!.limitOf("todo", "unstarted")).toBe(2 * OPEN_COLUMN_PAGE);
  expect(seen.pages!.limitOf("done", "done")).toBe(2 * CAPPED_COLUMN_PAGE);
  expect(seen.pages!.isPinned(card("i9"))).toBe(true);
  render("a"); // the same filter: kept
  expect(seen.pages!.limitOf("todo", "unstarted")).toBe(2 * OPEN_COLUMN_PAGE);
  render("b"); // another filter: first pages, no pins
  expect(seen.pages!.limitOf("todo", "unstarted")).toBe(OPEN_COLUMN_PAGE);
  expect(seen.pages!.limitOf("done", "done")).toBe(CAPPED_COLUMN_PAGE);
  expect(seen.pages!.isPinned(card("i9"))).toBe(false);
});

test("useColumnPages: a quick add's place stays pinned after the server's copy (another id) replaces the temp card", () => {
  const temp = card(`${TEMP_PREFIX}1`, "todo", "a5");
  render("a", new Map([["todo", [temp]]]));
  expect(seen.pages!.isPinned(temp)).toBe(true);
  render("a", new Map([["todo", [card("srv-1", "todo", "a5")]]]));
  expect(seen.pages!.isPinned(card("srv-1", "todo", "a5"))).toBe(true);
  expect(seen.pages!.isPinned(card("srv-2", "todo", "a6"))).toBe(false);
});
