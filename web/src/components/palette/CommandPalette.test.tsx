import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { INITIAL_PALETTE, paletteReducer } from "@/lib/palette";
import type { Item, Project, SearchResult } from "@/lib/types";
import { buildCommands } from "./commands";
import { CommandPalette, LIVE_DELAY_MS, SEARCH_DEBOUNCE_MS, type CommandPaletteProps } from "./CommandPalette";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.querySelectorAll("[data-test-panel]").forEach((n) => n.remove());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const item = (n: number, title: string): Item =>
  ({
    id: `id-${n}`,
    project_id: "p1",
    number: n,
    key: `BIL-${n}`,
    type: "task",
    title,
    status_id: "s1",
    priority: "none",
    sort_key: "a0",
    due_date: null,
    assignee_ids: [],
    label_ids: [],
    created_by: "u",
    requester: null,
    bug: null,
    version: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  }) as Item;

const PROJECT = { id: "p1", key: "BIL", name: "Billing", emoji: "💳" };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function Harness(props: Partial<CommandPaletteProps>) {
  const [state, dispatch] = useReducer(paletteReducer, paletteReducer(INITIAL_PALETTE, { type: "open" }));
  return (
    <CommandPalette
      state={state}
      dispatch={dispatch}
      opener={{ current: null }}
      localItems={[]}
      currentProject={PROJECT}
      statusName={() => "To Do"}
      projects={[] as Project[]}
      views={[]}
      commands={[]}
      levelOptions={() => []}
      recent={[]}
      onOpenTask={() => {}}
      onOpenProject={() => {}}
      onOpenView={() => {}}
      onCommand={() => {}}
      onOption={() => {}}
      {...props}
    />
  );
}

function render(props: Partial<CommandPaletteProps> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Harness {...props} />
      </QueryClientProvider>,
    ),
  );
  act(() => vi.advanceTimersByTime(0));
}

const input = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const live = () => document.querySelector("[data-palette-live]")!.textContent;

function type(text: string) {
  act(() => {
    const el = input();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function key(k: string) {
  act(() => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  });
}

/** Lets the fetch, response parsing and TanStack's batched notify (a 0 ms timer) run. */
async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      for (let j = 0; j < 5; j++) await Promise.resolve();
      vi.advanceTimersByTime(0);
    });
  }
}

const server = (n: number): SearchResult => ({ item: { ...item(100 + n, `Faktur ${n}`), project_id: "p2", key: `OPS-${n}` }, project: { id: "p2", key: "OPS", name: "Ops", emoji: "🛠" }, match: "title", snippet: null });

test("live region says 'Mencari…' after 150 ms, then '8 hasil'", async () => {
  let answer!: (r: Response) => void;
  fetchMock.mockReturnValue(new Promise<Response>((r) => (answer = r)));
  render();
  type("faktur");
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS - 1));
  expect(live()).toBe("");
  act(() => vi.advanceTimersByTime(1));
  expect(live()).toBe("Mencari…");
  expect(document.body.textContent).toContain("Mencari…");

  // The request leaves only after the debounce (F26: at least 250 ms).
  expect(SEARCH_DEBOUNCE_MS).toBeGreaterThanOrEqual(250);
  expect(fetchMock).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - LIVE_DELAY_MS));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toBe("/api/search?q=faktur&limit=20");

  answer(jsonResponse({ results: Array.from({ length: 8 }, (_, i) => server(i + 1)) }));
  await flush();
  expect(document.querySelectorAll('[role="option"][data-kind="task"]')).toHaveLength(8);
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS));
  expect(live()).toBe("8 hasil");
  // One live region only.
  expect(document.querySelectorAll('[role="status"], [aria-live]')).toHaveLength(1);
});

test("typing fast sends one search for the last text", async () => {
  fetchMock.mockImplementation(async () => jsonResponse({ results: [] }));
  render();
  for (const t of ["f", "fa", "fak", "fakt", "faktu", "faktur"]) {
    type(t);
    act(() => vi.advanceTimersByTime(100));
  }
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS));
  expect(live()).toBe('Tidak ada yang cocok dengan "faktur".');
  expect(document.body.textContent).toContain('Tidak ada yang cocok dengan "faktur".');
});

test("comment snippet renders as text with <mark> segments, never HTML", async () => {
  const r: SearchResult = {
    ...server(1),
    item: { ...server(1).item, title: "Bayar <b>vendor</b>" },
    match: "comment",
    snippet: [
      { text: '<img src=x onerror="alert(1)"> sudah ', hit: false },
      { text: "faktur", hit: true },
      { text: " dikirim", hit: false },
    ],
  };
  fetchMock.mockImplementation(async () => jsonResponse({ results: [r] }));
  render();
  type("faktur");
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  const row = document.querySelector('[role="option"][data-kind="task"]')!;
  expect(row).not.toBeNull();
  expect(row.querySelector("img, b")).toBeNull();
  expect(row.textContent).toContain('di komentar: …<img src=x onerror="alert(1)"> sudah faktur dikirim…');
  expect(row.textContent).toContain("Bayar <b>vendor</b>");
  const marks = [...row.querySelectorAll("mark")].map((m) => m.textContent);
  expect(marks).toContain("faktur");
});

test("focus returns to [data-panel-heading] after opening a task", async () => {
  const onOpenTask = vi.fn();
  fetchMock.mockImplementation(async () => jsonResponse({ results: [] }));
  const opener = document.createElement("button");
  document.body.append(opener);
  render({ localItems: [item(1, "Faktur bulanan")], onOpenTask });
  type("faktur");
  // Local results at once, before any request.
  const row = document.querySelector('[role="option"][data-kind="task"]')!;
  expect(row.textContent).toContain("BIL-1");
  expect(input().getAttribute("aria-activedescendant")).toBe(row.id);
  key("Enter");
  act(() => vi.advanceTimersByTime(0));
  expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ key: "BIL-1" }), PROJECT);
  expect(document.querySelector('[role="combobox"]')).toBeNull();

  // The panel shows up a moment later (a route change).
  const panel = document.createElement("div");
  panel.dataset.testPanel = "";
  panel.innerHTML = '<h2 tabindex="-1" data-panel-heading>BIL-1</h2>';
  act(() => vi.advanceTimersByTime(50));
  document.body.append(panel);
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
  expect(document.activeElement).toBe(panel.querySelector("[data-panel-heading]"));
  opener.remove();
});

test("'>' shows only commands; Esc in a level goes up, Esc at the top closes and focus goes back", () => {
  const onCommand = vi.fn();
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  const commands = buildCommands({ projectKey: "BIL", fase2: true, task: null, shortcutsHelp: false });
  render({ commands, localItems: [item(1, "Ganti tema laporan")], projects: [{ id: "p1", key: "TEMA", name: "Tema", emoji: "🎨" } as Project], opener: { current: opener }, onCommand, levelOptions: (l) => (l === "theme" ? [{ id: "dark", label: "Gelap" }] : []) });
  type("> tema");
  const groups = [...document.querySelectorAll('[role="group"]')].map((g) => document.getElementById(g.getAttribute("aria-labelledby")!)!.textContent);
  expect(groups).toEqual(["Perintah"]);
  expect([...document.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(["Ganti tema"]);

  key("Enter"); // opens the theme level
  expect(document.body.textContent).toContain("Ganti tema ›");
  expect(input().value).toBe("");
  key("Escape");
  expect(document.body.textContent).not.toContain("Ganti tema ›");
  expect(input().value).toBe("> tema");
  key("Escape");
  act(() => vi.advanceTimersByTime(10));
  expect(document.querySelector('[role="combobox"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

test("without a query: 'Terakhir dibuka' and 'Perintah'; a 429 shows the server's words", async () => {
  const commands = buildCommands({ projectKey: null, fase2: true, task: null, shortcutsHelp: false });
  fetchMock.mockImplementation(async () => jsonResponse({ error: { code: "rate_limited", message: "Terlalu banyak permintaan. Coba lagi sebentar lagi." } }, 429));
  render({
    commands,
    recent: [{ key: "OPS-7", item: { ...item(7, "Rapikan gudang"), key: "OPS-7" } as never, project: { id: "p2", key: "OPS", name: "Ops", emoji: "🛠" } }],
  });
  const labels = [...document.querySelectorAll('[role="group"]')].map((g) => document.getElementById(g.getAttribute("aria-labelledby")!)!.textContent);
  expect(labels).toEqual(["Terakhir dibuka", "Perintah"]);
  expect(document.body.textContent).toContain("Rapikan gudang");

  type("gudang");
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS));
  expect(document.body.textContent).toContain("Terlalu banyak permintaan. Coba lagi sebentar lagi.");
  expect(live()).toBe("Terlalu banyak permintaan. Coba lagi sebentar lagi.");
  // The last row searches the archive.
  const opts = [...document.querySelectorAll('[role="option"]')];
  expect(opts[opts.length - 1].textContent).toBe('Cari di arsip: "gudang"');
});
