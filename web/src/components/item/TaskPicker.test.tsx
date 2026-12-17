import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SEARCH_DEBOUNCE_MS } from "@/lib/palette";
import type { Item } from "@/lib/types";
import { TaskPicker, type TaskPickerProps } from "./TaskPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function item(n: number, title: string, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `TK-${n}`, type: "task", title, status_id: "s1", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

const items = [item(1, "Kasir offline"), item(2, "Printer struk"), item(3, "Laporan kasir harian"), item(12, "Ekspor CSV")];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchMock = vi.fn(async () => json({ results: [] }));
  vi.stubGlobal("fetch", fetchMock);
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function render(over: Partial<TaskPickerProps> = {}) {
  const onPick = vi.fn();
  const qc = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <TaskPicker projectId="p1" projectKey="TK" items={items} exclude={["i1"]} onPick={onPick} label="Task terkait" includeArchived {...over} />
      </QueryClientProvider>,
    ),
  );
  return onPick;
}

const input = () => host.querySelector<HTMLInputElement>('[role="combobox"]')!;
const options = () => [...host.querySelectorAll<HTMLElement>('[role="option"]')];
const optionTexts = () => options().map((o) => o.textContent?.replace(/\s+/g, " ").trim());

function type(text: string) {
  const el = input();
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function afterDebounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 10);
  });
  for (let i = 0; i < 5; i++) await act(async () => await vi.advanceTimersByTimeAsync(0));
}

function key(k: string) {
  act(() => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  });
}

test("TaskPicker finds by key and title, excludes the item itself, and says 'Task tidak ditemukan.' for an unknown key", async () => {
  const onPick = render();
  // A visible label names the combobox.
  const label = host.querySelector<HTMLLabelElement>(`label[for="${input().id}"]`);
  expect(label?.textContent).toBe("Task terkait");

  // By key: the full key, or just its number.
  type("TK-2");
  expect(optionTexts()[0]).toContain("TK-2");
  expect(optionTexts()[0]).toContain("Printer struk");
  type("12");
  expect(optionTexts()[0]).toContain("TK-12");

  // By title; the item itself (TK-1 "Kasir offline") is never offered.
  type("kasir");
  expect(optionTexts()).toHaveLength(1);
  expect(optionTexts()[0]).toContain("Laporan kasir harian");
  expect(host.textContent).not.toContain("Kasir offline");
  type("TK-1");
  expect(optionTexts().some((t) => t?.startsWith("TK-1 "))).toBe(false);

  // Arrow + Enter picks.
  type("kasir");
  key("ArrowDown");
  expect(input().getAttribute("aria-activedescendant")).toBe(options()[0].id);
  key("Enter");
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "i3" }));

  // A key that is neither on the board nor in the archive.
  type("TK-99");
  await afterDebounce();
  const searched = fetchMock.mock.calls.map((c) => String(c[0])).find((u) => u.startsWith("/api/search?"));
  expect(searched).toBeDefined();
  const params = new URL(searched!, "http://x").searchParams;
  expect(params.get("q")).toBe("TK-99");
  expect(params.get("project_id")).toBe("p1");
  expect(params.get("scope")).toBe("archived");
  expect(options()).toHaveLength(0);
  expect(host.textContent).toContain("Task tidak ditemukan.");
});

test("archived tasks come from the archive search, labelled 'Arsip'; the parent picker (active only) never asks", async () => {
  const archived = item(40, "Kasir versi lama", { archived_at: "2026-12-01T00:00:00Z" });
  fetchMock.mockImplementation(async () => json({ results: [{ item: archived, project: { id: "p1", key: "TK", name: "Toko", emoji: "" }, match: "title", snippet: null }] }));
  const onPick = render();
  type("kasir");
  await afterDebounce();
  expect(optionTexts()).toHaveLength(2);
  expect(optionTexts()[1]).toContain("TK-40");
  expect(optionTexts()[1]).toContain("Arsip");
  act(() => options()[1].click());
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "i40" }));

  // Active only: no request at all, and an unknown key is "not found" at once.
  fetchMock.mockClear();
  act(() => root.unmount());
  root = createRoot(host);
  render({ includeArchived: false });
  type("TK-99");
  await afterDebounce();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Task tidak ditemukan.");
});
