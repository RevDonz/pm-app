import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { INITIAL_PALETTE, paletteReducer } from "@/lib/palette";
import { ENABLED_LAYOUTS, LAYOUT_META } from "@/lib/layouts";
import type { PageSearchHit } from "@/lib/search";
import type { Item, Project, SearchResult } from "@/lib/types";
import { ARCHIVE_IN_INTAKE, ARCHIVE_NOT_CLOSED, ARCHIVE_OPEN_SUBTASKS } from "@/lib/archive";
import { CHORDS } from "@/lib/shortcuts";
import { taskArchiveBlockReason, buildCommands, commandHref, hideShortcutHints, keysText, levelOptions } from "./commands";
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
    requester: null, requesters: [],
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
      onOpenPage={() => {}}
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
  const onOpenTask = vi.fn();
  render({ onOpenTask });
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
  // A hit in a comment opens the task with its comments shown.
  key("Enter");
  act(() => vi.advanceTimersByTime(0));
  expect(onOpenTask).toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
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
  const commands = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: null, shortcutsHelp: false });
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

test("'>' with no matching command shows the visible no-match line, not an empty box", () => {
  const commands = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: null, shortcutsHelp: false });
  render({ commands });
  type(">zzz");
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(0);
  const line = [...document.querySelectorAll('[role="listbox"] p')].map((p) => p.textContent);
  expect(line).toEqual(['Tidak ada yang cocok dengan "zzz".']);
  // A query that still matches a command shows no such line.
  type("> tema");
  expect([...document.querySelectorAll('[role="listbox"] p')]).toHaveLength(0);
});

test("without a query: 'Terakhir dibuka' and 'Perintah'; a 429 shows the server's words", async () => {
  const commands = buildCommands({ projectKey: null, fase2: true, fase3: false, task: null, shortcutsHelp: false });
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

test("commands: task ones only with a panel open; 'Arsipkan task' only when archiving is allowed", () => {
  const statuses = [
    { id: "todo", name: "To Do", category: "unstarted", position: 1, color: "" },
    { id: "done", name: "Done", category: "done", position: 2, color: "" },
  ] as const;
  const done = { ...item(1, "Selesai"), status_id: "done" };
  const ids = (task: Parameters<typeof buildCommands>[0]["task"], fase2 = true) => buildCommands({ projectKey: "BIL", fase2, fase3: false, task, shortcutsHelp: false }).map((c) => c.id);

  const goLayouts = ENABLED_LAYOUTS.map((l) => LAYOUT_META[l].command);
  expect(ids(null)).not.toContain("status");
  expect(ids(null)).toEqual(["new-task", ...goLayouts, "go-cycles", "go-modules", "go-intake", "go-analytics", "go-archive", "go-inbox", "go-docs", "theme"]);
  expect(ids(null, false)).toEqual(["new-task", ...goLayouts, "go-inbox", "go-docs", "theme"]);
  expect(buildCommands({ projectKey: null, fase2: true, fase3: false, task: null, shortcutsHelp: true }).map((c) => c.id)).toEqual(["go-analytics", "go-inbox", "go-docs", "theme", "shortcuts"]);
  // An archived project has no quick add: no "Buat task baru" (N would close the panel for nothing).
  expect(buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: null, shortcutsHelp: false, projectArchived: true }).map((c) => c.id)).toEqual([
    ...goLayouts, "go-cycles", "go-modules", "go-intake", "go-analytics", "go-archive", "go-inbox", "go-docs", "theme",
  ]);

  const withTask = ids({ item: done, statuses: [...statuses], items: [done] });
  expect(withTask.slice(0, 9)).toEqual(["status", "assign", "assign-me", "priority", "labels", "cycle", "copy-link", "archive", "delete"]);
  // Not closed, an intake request, or an open sub-task: no archive command.
  expect(taskArchiveBlockReason({ item: { ...done, status_id: "todo" }, statuses: [...statuses], items: [] })).toBe(ARCHIVE_NOT_CLOSED);
  expect(taskArchiveBlockReason({ item: { ...done, intake_state: "pending" }, statuses: [...statuses], items: [] })).toBe(ARCHIVE_IN_INTAKE);
  const child = { ...item(2, "Sub"), parent_id: done.id, status_id: "todo" };
  expect(taskArchiveBlockReason({ item: done, statuses: [...statuses], items: [done, child] })).toBe(ARCHIVE_OPEN_SUBTASKS);
  expect(ids({ item: done, statuses: [...statuses], items: [done, child] })).not.toContain("archive");
  expect(taskArchiveBlockReason({ item: done, statuses: [...statuses], items: [done, { ...child, status_id: "done" }] })).toBeNull();


  // An intake request (Intake page, Task 37's A/I/P/L there): no status, cycle or archive; assign, priority and labels stay.
  const request = ids({ item: { ...done, intake_state: "pending" }, statuses: [...statuses], items: [] });
  expect(request.slice(0, 7)).toEqual(["assign", "assign-me", "priority", "labels", "copy-link", "delete", "new-task"]);
  // A declined one (Intake › Ditolak, lookup only): the api still takes PATCH and delete on it, never a move, cycle or archive.
  // An archived task (Arsip page, lookup only): read-only, so only its link (round 3).
  expect(ids({ item: { ...done, archived_at: "2026-12-10T00:00:00Z" }, statuses: [...statuses], items: [] }).filter((c) => !c.startsWith("go-") && c !== "new-task" && c !== "theme")).toEqual(["copy-link"]);
  const declinedIds = ids({ item: { ...done, intake_state: "declined" }, statuses: [...statuses], items: [] });
  expect(declinedIds.slice(0, 6)).toEqual(["assign", "assign-me", "priority", "labels", "copy-link", "delete"]);
  expect(ids({ item: { ...done, intake_state: "accepted" }, statuses: [...statuses], items: [done] })).toContain("status");
});

test("hideShortcutHints: with the one-key switch off no row shows a key, 'Pintasan keyboard' included (? is off too)", () => {
  const all = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: null, shortcutsHelp: true });
  const hidden = hideShortcutHints(all);
  expect(all.find((c) => c.id === "shortcuts")?.keys).toEqual(["?"]);
  expect(hidden.filter((c) => c.keys).map((c) => c.id)).toEqual([]);
  expect(hidden.map((c) => c.id)).toEqual(all.map((c) => c.id));
});

test("levelOptions: an ended cycle is not offered unless the task is in it; the current value is checked", () => {
  const cycles = [
    { id: "c-old", name: "Sprint lama", start_date: "2026-11-01", end_date: "2026-11-14" },
    { id: "c-now", name: "Sprint 12", start_date: "2026-12-07", end_date: "2026-12-20" },
  ] as never[];
  const now = Date.parse("2026-12-11T05:00:00Z");
  const base = { statuses: [], members: [], labels: [], cycles, meId: "u", theme: "dark", now };
  expect(levelOptions("cycle", { ...base, item: item(1, "x") }).map((o) => [o.label, !!o.checked])).toEqual([
    ["Tanpa siklus", true],
    ["Sprint 12", false],
  ]);
  expect(levelOptions("cycle", { ...base, item: { ...item(1, "x"), cycle_id: "c-old" } }).map((o) => o.label)).toEqual(["Tanpa siklus", "Sprint lama", "Sprint 12"]);
  expect(levelOptions("theme", { ...base, item: null }).find((o) => o.checked)?.label).toBe("Gelap");
  expect(keysText(["G", "B"])).toBe("G lalu B");
});

test("a 503 search_timeout shows the api's words; Enter on the error row asks again", async () => {
  fetchMock.mockImplementation(async () =>
    jsonResponse({ error: { code: "search_timeout", message: "Pencarian terlalu lama. Coba kata kunci yang lebih spesifik." } }, 503),
  );
  render();
  type("a");
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  const row = document.querySelector('[role="option"][data-kind="retry"]')!;
  expect(row.textContent).toContain("Pencarian terlalu lama. Coba kata kunci yang lebih spesifik.");
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS));
  expect(live()).toBe("Pencarian terlalu lama. Coba kata kunci yang lebih spesifik.");
  expect(input().getAttribute("aria-activedescendant")).toBe(row.id);
  key("Enter");
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("an answer that arrives late for an older text is never shown, and its request is aborted", async () => {
  const pending: { url: string; signal: AbortSignal; answer: (r: Response) => void }[] = [];
  fetchMock.mockImplementation((url: string, init: RequestInit) => new Promise<Response>((answer) => pending.push({ url, signal: init.signal!, answer })));
  render();
  type("fak");
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  type("faktur");
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  expect(pending.map((p) => p.url)).toEqual(["/api/search?q=fak&limit=20", "/api/search?q=faktur&limit=20"]);
  expect(pending[0].signal.aborted).toBe(true);

  const older = { ...server(1), item: { ...server(1).item, title: "Pakai fakta lama" } };
  pending[1].answer(jsonResponse({ results: [server(2)] }));
  await flush();
  pending[0].answer(jsonResponse({ results: [older] }));
  await flush();
  const rows = [...document.querySelectorAll('[role="option"][data-kind="task"]')].map((r) => r.textContent);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("Faktur 2");
  expect(document.body.textContent).not.toContain("Pakai fakta lama");
});

test("IME: nothing is searched while composing; Esc during a composition neither goes up nor closes", async () => {
  fetchMock.mockImplementation(async () => jsonResponse({ results: [] }));
  render({ levelOptions: () => [] });
  act(() => {
    input().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  });
  act(() => {
    const el = input();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, "かな");
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  });
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS * 2));
  expect(fetchMock).not.toHaveBeenCalled();

  act(() => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
  });
  expect(document.querySelector('[role="combobox"]')).not.toBeNull();

  act(() => {
    input().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "かな" }));
  });
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toBe(`/api/search?q=${encodeURIComponent("かな")}&limit=20`);
});

test("a nested level starts on the current value, says what it searches, and shows no second heading", () => {
  const commands = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: { item: item(1, "x"), statuses: [], items: [] }, shortcutsHelp: false });
  render({
    commands,
    levelOptions: (l) =>
      l === "status"
        ? [
            { id: "s0", label: "Backlog" },
            { id: "s1", label: "To Do", checked: true },
            { id: "s2", label: "Done" },
          ]
        : [],
  });
  type("ubah status");
  key("Enter");
  expect(input().placeholder).toBe("Cari status…");
  const active = document.getElementById(input().getAttribute("aria-activedescendant")!)!;
  expect(active.textContent).toContain("To Do");
  const group = document.querySelector('[role="group"]')!;
  expect(document.getElementById(group.getAttribute("aria-labelledby")!)!.className).toBe("sr-only");
  // A read-only task (archived, or of an archived project) offers no write command at all: only its link.
  const WRITES = ["status", "assign", "assign-me", "priority", "labels", "cycle", "archive", "delete"];
  const ro = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: { item: { ...item(1, "x"), archived_at: "2026-12-01T00:00:00Z" }, statuses: [], items: [], projectArchived: false }, shortcutsHelp: false }).map((c) => c.id);
  const roProject = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: { item: item(1, "x"), statuses: [], items: [], projectArchived: true }, shortcutsHelp: false }).map((c) => c.id);
  for (const ids of [ro, roProject]) {
    for (const w of WRITES) expect(ids).not.toContain(w);
    expect(ids).toContain("copy-link");
  }
});

test("a row of another project shows its project's name where the status would be", async () => {
  fetchMock.mockImplementation(async () => jsonResponse({ results: [server(3)] }));
  render();
  type("faktur");
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  const row = document.querySelector('[role="option"][data-kind="task"]')!;
  expect(row.textContent).toContain("Ops");
  expect(row.textContent).not.toContain("To Do"); // statusName is only for the project on screen
});

test("local task search runs once per query, not on every re-render, and can read the items again (M6)", () => {
  const items = [item(1, "Selaras"), item(2, "Lain")];
  let passes = 0;
  const counted: Iterable<Item> & { length?: number } = {
    *[Symbol.iterator]() {
      passes++;
      yield* items;
    },
  };
  fetchMock.mockResolvedValue(jsonResponse({ results: [] }));
  render({ localItems: counted as never });
  type("Sel");
  const after = passes;
  expect(after).toBeGreaterThan(0);
  expect(document.body.textContent).toContain("Selaras");
  // Something unrelated changes (a fresh callback each render, as the host passes): no new pass over the store.
  render({ localItems: counted as never, onOpenView: () => {} });
  render({ localItems: counted as never, onOpenView: () => {} });
  expect(passes).toBe(after);
});

// --- pages (Fase 3, spec §5.6.5)

/** A hit as the api sends it (search.PageHit, TestSearchPagesTitleAndContent). */
const pageHit = (id: string, over: Partial<PageSearchHit> & { title?: string } = {}): PageSearchHit => ({
  page: { id, title: over.title ?? `Notulen ${id}`, project_id: "p2" },
  project: over.project ?? { id: "p2", key: "OPS", name: "Ops", emoji: "🛠" },
  match: over.match ?? "title",
  snippet: over.snippet ?? null,
});
const groupLabels = () => [...document.querySelectorAll('[role="group"]')].map((g) => (g.getAttribute("aria-labelledby") ? document.getElementById(g.getAttribute("aria-labelledby")!)!.textContent : g.getAttribute("aria-label")));
const options = () => [...document.querySelectorAll('[role="option"]')];
const activeOption = () => document.querySelector('[role="option"][aria-selected="true"]')!;
async function search(text: string) {
  type(text);
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS));
}

test("palette shows a Halaman group with snippet segments as text, never HTML", async () => {
  const onOpenPage = vi.fn();
  const content = pageHit("pg1", {
    title: "Rapat <b>tim</b>",
    match: "content",
    snippet: [{ text: '<img src=x onerror="alert(1)"> kirim ', hit: false }, { text: "faktur", hit: true }, { text: " besok", hit: false }],
  });
  const pages = [content, pageHit("pg2", { title: "" }), ...["pg3", "pg4", "pg5", "pg6"].map((id) => pageHit(id))];
  fetchMock.mockImplementation(async () => jsonResponse({ results: [server(1)], pages }));
  render({ onOpenPage });
  await search("faktur");
  expect(groupLabels()).toEqual(["Task", "Halaman", "Arsip"]);
  const rows = [...document.querySelectorAll('[role="option"][data-kind="page"]')];
  expect(rows).toHaveLength(5); // whatever the api sends
  expect(rows[0].querySelector("img, b")).toBeNull();
  expect(rows[0].querySelector("svg")).not.toBeNull();
  expect(rows[0].textContent).toContain("Rapat <b>tim</b>");
  expect(rows[0].textContent).toContain('<img src=x onerror="alert(1)"> kirim faktur besok');
  expect([...rows[0].querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["faktur"]);
  expect(rows[0].textContent).toContain("Ops");
  expect(rows[1].textContent).toContain("Tanpa judul");
  expect(live()).toBe("6 hasil");

  // ↓ walks from the last task into the pages, ↑ back; Enter opens.
  expect(activeOption()).toBe(options()[0]);
  key("ArrowDown");
  expect(activeOption()).toBe(rows[0]);
  key("ArrowUp");
  expect(activeOption().getAttribute("data-kind")).toBe("task");
  key("ArrowDown");
  key("Enter");
  act(() => vi.advanceTimersByTime(0));
  expect(onOpenPage).toHaveBeenCalledWith(content);
  expect(document.querySelector("[data-palette]")).toBeNull();
});

test("no Halaman group: an api without pages, an api that skipped them ([]), a 429", async () => {
  for (const body of [{ results: [server(1)] }, { results: [server(1)], pages: [] }, { results: [server(1)], pages: null }]) {
    fetchMock.mockImplementation(async () => jsonResponse(body));
    render();
    await search("faktur");
    expect(groupLabels()).toEqual(["Task", "Arsip"]);
    expect(live()).toBe("1 hasil");
    act(() => root.render(null));
  }
  fetchMock.mockImplementation(async () => jsonResponse({ error: { code: "rate_limited", message: "Terlalu banyak permintaan. Coba lagi sebentar lagi." } }, 429));
  render();
  await search("faktur");
  expect(groupLabels()).toEqual(["Task", "Arsip"]);
  expect(live()).toBe("Terlalu banyak permintaan. Coba lagi sebentar lagi.");
});

test("only pages found: no empty Task heading and no 'Tidak ada yang cocok'; the archive level has the pages too", async () => {
  fetchMock.mockImplementation(async () => jsonResponse({ results: [], pages: [pageHit("pg1")] }));
  render();
  await search("notulen");
  expect(groupLabels()).toEqual(["Halaman", "Arsip"]);
  expect(document.body.textContent).not.toContain("Tidak ada yang cocok");
  expect(activeOption().getAttribute("data-kind")).toBe("page");
  key("ArrowDown");
  key("Enter"); // Cari di arsip
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  act(() => vi.advanceTimersByTime(LIVE_DELAY_MS));
  expect(String(fetchMock.mock.calls.at(-1)![0])).toContain("scope=archived");
  expect(groupLabels()).toEqual(["Halaman"]);
});

test("the highlighted row stays the same when the answer puts pages above it", async () => {
  const commands = buildCommands({ projectKey: null, fase2: true, fase3: true, task: null, shortcutsHelp: false });
  fetchMock.mockImplementation(async () => jsonResponse({ results: [server(1)], pages: [pageHit("pg1")] }));
  render({ commands });
  type("tema");
  key("ArrowDown");
  const before = activeOption().textContent;
  expect(before).toBe('Cari di arsip: "tema"');
  act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
  await flush();
  expect(groupLabels()).toEqual(["Task", "Halaman", "Perintah", "Arsip"]);
  expect(activeOption().textContent).toBe(before);
});

test("while typing on, pages that still match by title stay; content hits wait for the answer", async () => {
  fetchMock.mockImplementationOnce(async () => jsonResponse({ results: [], pages: [pageHit("pg1", { title: "Faktur lama" }), pageHit("pg2", { title: "Rapat", match: "content", snippet: [{ text: "faktur", hit: true }] })] }));
  render();
  await search("faktur");
  expect(document.querySelectorAll('[data-kind="page"]')).toHaveLength(2);
  fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
  type("faktur l");
  expect([...document.querySelectorAll('[data-kind="page"]')].map((r) => r.textContent)).toEqual([expect.stringContaining("Faktur lama")]);
});

test("'Ke Halaman' and G then H open /p/KEY/pages; 'Halaman baru' is absent in an archived project", () => {
  const ctx = { projectKey: "BIL", fase2: true, fase3: true, task: null, shortcutsHelp: false };
  const all = buildCommands(ctx);
  const go = all.find((c) => c.id === "go-pages")!;
  expect(go).toMatchObject({ label: "Ke Halaman", keys: ["G", "H"], keywords: "pages wiki dokumen catatan" });
  expect(commandHref("go-pages", "BIL")).toBe("/p/BIL/pages");
  expect(CHORDS["g h"]).toBe("go-pages");
  // Tab order (G87): after Intake, before Arsip.
  expect(all.map((c) => c.id).filter((id) => ["go-intake", "go-pages", "go-archive"].includes(id))).toEqual(["go-intake", "go-pages", "go-archive"]);
  expect(all.find((c) => c.id === "new-page")?.label).toBe("Halaman baru");
  const ids = (over: object) => buildCommands({ ...ctx, ...over }).map((c) => c.id);
  expect(ids({ projectArchived: true })).toContain("go-pages");
  expect(ids({ projectArchived: true })).not.toContain("new-page");
  for (const over of [{ fase3: false }, { projectKey: null }]) {
    expect(ids(over)).not.toContain("go-pages");
    expect(ids(over)).not.toContain("new-page");
  }
});
