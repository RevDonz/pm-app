import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { lookupQueryKey } from "@/lib/search";
import { ProjectSync, type SyncEvent } from "@/lib/sync/ProjectSync";
import type { useProject } from "@/lib/sync/useProject";
import type { Item, Project, Snapshot, Status, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { ItemPanel } from "./ItemPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const ref = { id: "p1", key: "TK", name: "Toko", emoji: "" };
const statuses = [{ id: "s1", name: "Done", category: "done", color: "#000", position: 1 }] as unknown as Status[];
const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i7", project_id: "p1", number: 7, key: "TK-7", type: "task", title: "Laporan harian", status_id: "s1", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1, has_description: false,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ev = (seq: number, type: string, payload: unknown, version: number): SyncEvent => ({ seq, type, entity_id: "i7", version, client_mutation_id: null, actor_user_id: "u-other", payload });

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let qc: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;
const archivedCopy = { ...item({ version: 2, archived_at: "2026-12-11T03:00:00Z", title: "Laporan harian (diarsipkan)" }), description: null };

beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient();
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items: [item()], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith("/api/items/lookup?key=TK-7")) return json({ item: archivedCopy, project: ref });
    if (url === "/api/items/i7") return json({ item: archivedCopy, comments: [], activity: [] });
    return json({ error: { code: "not_found", message: "x" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function render(itemKey: string) {
  const draw = () => {
    const st = sync.getState();
    const state = { ...st, sync, presence: [], setOpenItem: () => {} } as unknown as ReturnType<typeof useProject>;
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>
          <ItemPanel itemKey={itemKey} project={state} onClose={() => {}} onOpenKey={() => {}} />
        </UserProvider>
      </QueryClientProvider>,
    );
  };
  act(draw);
  sync.subscribe(() => act(draw));
}
async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}
/** The title: an editable textarea, or text on a read-only (archived) task. */
const title = () =>
  document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value ?? document.querySelector('[role="dialog"] [data-panel-title]')?.textContent;
const banner = () => document.querySelector('[role="dialog"] [data-archived-banner]')?.textContent ?? null;
const controls = () => document.querySelectorAll('[role="dialog"] input, [role="dialog"] select, [role="dialog"] textarea, [role="dialog"] [contenteditable="true"]').length;
const addRelationButton = () => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Tambah relasi");
const lookups = () => fetchMock.mock.calls.filter((c) => String(c[0]).startsWith("/api/items/lookup")).length;

test("a task archived under the open panel is asked again (a primed, older lookup copy is not trusted): archived copy, read-only", async () => {
  // An older lookup copy (from before the archive, e.g. the palette's) is in the cache and still "fresh".
  qc.setQueryData(lookupQueryKey("TK-7"), { item: { ...item(), description: null }, project: ref });
  render("tk-7"); // keys are matched without regard to case
  await settle();
  expect(title()).toBe("Laporan harian");
  expect(addRelationButton()).toBeDefined();
  expect(lookups()).toBe(0); // on the board: no lookup at all

  // Archived by someone else: off the board.
  act(() => sync.onEvent(ev(2, "item.deleted", { id: "i7", reason: "archived" }, 2)));
  await settle();
  expect(sync.getState().items.has("i7")).toBe(false);
  expect(lookups()).toBe(1);
  expect(title()).toBe("Laporan harian (diarsipkan)");
  // Read-only: no relation writes on an archived task; the banner names the WIB day (03:00Z = 10:00 WIB, 11 Des).
  expect(addRelationButton()).toBeUndefined();
  expect(banner()).toContain("Task ini diarsipkan pada 11 Des 2026.");
  // Every field is text: no input, select, textarea or editor anywhere in the panel (not disabled controls).
  expect(controls()).toBe(0);
  expect(document.querySelector('[role="dialog"] [data-readonly-fields]')).not.toBeNull();
  // The looked-up copy never entered the store.
  expect(sync.getState().items.has("i7")).toBe(false);
  expect(sync.getState().intake.has("i7")).toBe(false);

  // Restored by someone else: the live store copy wins over the lookup's.
  act(() => sync.onEvent(ev(3, "item.created", item({ version: 3, title: "Laporan harian v2" }), 3)));
  await settle();
  expect(title()).toBe("Laporan harian v2");
  expect(addRelationButton()).toBeDefined();
  expect(banner()).toBeNull();
});
