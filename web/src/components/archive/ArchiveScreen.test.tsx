import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Status } from "@/lib/types";
import { archiveListStale, ArchiveScreen } from "./ArchiveScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const statuses = [{ id: "s-done", name: "Done", category: "done", color: "#000", position: 1 }] as unknown as Status[];
function item(n: number, title: string): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `TK-${n}`, type: "task", title, status_id: "s-done", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 2, has_description: false,
    created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", archived_at: "2026-12-02T18:30:00Z",
  };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: HTMLDivElement;
let root: Root;
let answer: (url: string, init?: RequestInit) => Response;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => answer(url, init));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(projectArchived = false) {
  const qc = new QueryClient();
  const sync = new ProjectSync("p1", "u-me");
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <ArchiveScreen projectId="p1" sync={sync} statuses={statuses} projectArchived={projectArchived} hrefFor={(it) => `?item=${it.key}`} />
      </QueryClientProvider>,
    ),
  );
}
async function settle(ms = 0) {
  await act(async () => await new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}
async function type(text: string) {
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle(300); // past the 250 ms debounce
}
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name) as HTMLButtonElement | undefined;

test("archive page empty and no-match copy", async () => {
  answer = () => json({ items: [], next_cursor: null });
  render();
  // Skeleton rows while loading.
  expect(host.querySelectorAll("[data-skeleton-row]").length).toBeGreaterThan(0);
  await settle();
  expect(host.querySelector("h2")?.textContent).toBe("Arsip");
  expect(host.querySelector('label[for]')?.textContent).toBe("Cari di arsip");
  expect(host.textContent).toContain("Belum ada task yang diarsipkan.");

  await type("laporan");
  expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/projects/p1/archived?q=laporan");
  expect(host.textContent).toContain('Tidak ada task arsip yang cocok dengan "laporan".');
});

test("rows show key, title, status and the WIB archive day; Pulihkan restores and drops the row", async () => {
  answer = (url, init) => {
    if (url === "/api/items/i3/unarchive" && init?.method === "POST") return json({ id: "i3", version: 3 });
    return json({ items: [item(3, "Laporan harian"), item(4, "Rekap")], next_cursor: null });
  };
  render();
  await settle();
  const row = host.querySelector('[data-archived-row="TK-3"]')!;
  expect(row.textContent).toContain("TK-3");
  expect(row.textContent).toContain("Laporan harian");
  expect(row.textContent).toContain("Done");
  expect(row.textContent).toContain("Diarsipkan 3 Des"); // 18:30Z on 2 Dec is 3 Dec in WIB
  expect(row.querySelector("a")?.getAttribute("href")).toBe("?item=TK-3");

  act(() => row.querySelector<HTMLButtonElement>('button[aria-label="Pulihkan TK-3"]')!.click());
  await settle();
  expect(host.querySelector('[data-archived-row="TK-3"]')).toBeNull();
  expect(host.querySelector('[data-archived-row="TK-4"]')).not.toBeNull();
  expect(getSnackbar()?.text).toBe("TK-3 dipulihkan.");
});

test("an archived project lists its archive without Pulihkan; a failed load offers Coba lagi", async () => {
  answer = () => json({ items: [item(3, "Laporan harian")], next_cursor: null });
  render(true);
  await settle();
  expect(host.querySelector('[data-archived-row="TK-3"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="Pulihkan TK-3"]')).toBeNull();
  act(() => root.unmount());

  root = createRoot(host);
  answer = () => json({ error: { code: "internal", message: "x" } }, 500);
  render();
  await settle(50);
  await settle(1200); // the one retry
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Arsip tidak bisa dimuat.");
  answer = () => json({ items: [], next_cursor: null });
  act(() => button("Coba lagi")!.click());
  await settle();
  expect(host.textContent).toContain("Belum ada task yang diarsipkan.");
});

test("archiveListStale: archives, reloads and events about listed tasks; never a new or a board task's change", () => {
  const listed = () => new Set(["i3"]);
  const ev = (type: string, payload: unknown, entity_id = "x") => ({ seq: 1, type, entity_id, version: 1, client_mutation_id: null, actor_user_id: "u", payload });
  expect(archiveListStale(null, listed)).toBe(true);
  expect(archiveListStale(ev("project.resync", {}), listed)).toBe(true);
  expect(archiveListStale(ev("item.deleted", { id: "i9", reason: "archived" }), listed)).toBe(true);
  expect(archiveListStale(ev("item.created", { id: "i3" }), listed)).toBe(true); // restored
  expect(archiveListStale(ev("item.deleted", { id: "i3", reason: "deleted" }), listed)).toBe(true);
  expect(archiveListStale(ev("item.created", { id: "i9" }), listed)).toBe(false); // a new task
  expect(archiveListStale(ev("item.updated", { id: "i9" }), listed)).toBe(false);
  expect(archiveListStale(ev("item.deleted", { id: "i9", reason: "deleted" }), listed)).toBe(false);
  expect(archiveListStale(ev("comment.created", { item_id: "i3" }), listed)).toBe(false);
});

test("coming back to the archive shows what was archived meanwhile, though the app keeps queries fresh for 30 s", async () => {
  // The app's own default (app/providers.tsx): a list opened a moment ago is not asked for again by itself.
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
  const sync = new ProjectSync("p1", "u-me");
  const mount = () =>
    act(() =>
      root.render(
        <QueryClientProvider client={qc}>
          <ArchiveScreen projectId="p1" sync={sync} statuses={statuses} projectArchived={false} hrefFor={(it) => `?item=${it.key}`} />
        </QueryClientProvider>,
      ),
    );
  answer = () => json({ items: [item(1, "Lama")], next_cursor: null });
  mount();
  await settle();
  expect(host.textContent).toContain("Lama");
  act(() => root.render(null)); // the board's tab: the archive screen is gone
  answer = () => json({ items: [item(2, "Baru diarsipkan"), item(1, "Lama")], next_cursor: null });
  mount();
  await settle();
  expect(host.textContent).toContain("Baru diarsipkan");
});
