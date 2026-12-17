import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ARCHIVE_NOT_CLOSED, ARCHIVE_OPEN_SUBTASKS } from "@/lib/archive";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { useProject } from "@/lib/sync/useProject";
import type { Item, Project, Snapshot, Status, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { ItemPanel } from "./ItemPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const statuses = [
  { id: "s-todo", name: "To Do", category: "unstarted", color: "#000", position: 1 },
  { id: "s-done", name: "Done", category: "done", color: "#000", position: 2 },
] as unknown as Status[];
const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i7", project_id: "p1", number: 7, key: "TK-7", type: "task", title: "Laporan harian", status_id: "s-done", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1, has_description: false,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let fetchMock: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn<() => void>>;

function setup(items: Item[]) {
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items, relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
}

beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  onClose = vi.fn<() => void>();
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/items/i7/archive" && init?.method === "POST") return json({ id: "i7", version: 2 });
    if (url === "/api/items/i7") return json({ item: { ...item(), description: null }, comments: [], activity: [] });
    return json({ error: { code: "not_found", message: "x" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function render(itemKey: string) {
  const qc = new QueryClient();
  const draw = () => {
    const st = sync.getState();
    const state = { ...st, sync, presence: [], setOpenItem: () => {} } as unknown as ReturnType<typeof useProject>;
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>
          <ItemPanel itemKey={itemKey} project={state} onClose={onClose} onOpenKey={() => {}} />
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
function openMenu() {
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Aksi lain untuk TK-7"]')!;
  act(() => trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })));
}
const menuItem = (text: string) => [...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.startsWith(text)) as HTMLElement | undefined;

test("Arsipkan is disabled with its reason as text for an open task and for one with an open sub-task", async () => {
  setup([item({ status_id: "s-todo" })]);
  render("TK-7");
  await settle();
  openMenu();
  let entry = menuItem("Arsipkan")!;
  expect(entry.getAttribute("aria-disabled")).toBe("true");
  expect(entry.textContent).toContain(ARCHIVE_NOT_CLOSED);
  act(() => entry.click());
  expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith("/archive"))).toBe(false);
  act(() => root.unmount());

  root = createRoot(host);
  setup([item(), item({ id: "c1", key: "TK-8", number: 8, parent_id: "i7", status_id: "s-todo" })]);
  render("TK-7");
  await settle();
  openMenu();
  entry = menuItem("Arsipkan")!;
  expect(entry.getAttribute("aria-disabled")).toBe("true");
  expect(entry.textContent).toContain(ARCHIVE_OPEN_SUBTASKS);
});

test("archiving from the panel: the card leaves at once, the panel closes, and the snackbar offers Urungkan", async () => {
  setup([item()]);
  render("TK-7");
  await settle();
  openMenu();
  const entry = menuItem("Arsipkan")!;
  expect(entry.getAttribute("aria-disabled")).toBeNull();
  expect(menuItem("Salin tautan")).toBeDefined();
  act(() => entry.click());
  expect(sync.getState().items.has("i7")).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
  await settle();
  const posted = fetchMock.mock.calls.find((c) => c[0] === "/api/items/i7/archive");
  expect(posted?.[1]?.method).toBe("POST");
  const snack = getSnackbar();
  expect(snack?.text).toBe("TK-7 diarsipkan.");
  expect(snack?.action?.label).toBe("Urungkan");
  expect(snack?.statusId).toBe("s-done");

  // Urungkan: POST unarchive (the item.created echo brings the card back).
  snack!.action!.run();
  await settle();
  expect(fetchMock.mock.calls.some((c) => c[0] === "/api/items/i7/unarchive" && c[1]?.method === "POST")).toBe(true);
});

test("an intake request gets no Arsipkan; a read-only task gets neither Arsipkan nor Hapus, but Salin tautan", async () => {
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items: [], intake: [item({ intake_state: "pending" })], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
  render("TK-7");
  await settle();
  openMenu();
  expect(menuItem("Hapus task")).toBeDefined();
  expect(menuItem("Arsipkan")).toBeUndefined();
  act(() => root.unmount());

  root = createRoot(host);
  setup([item()]);
  sync.setSnapshot({ project: { ...project, archived_at: "2026-12-11T00:00:00Z" }, statuses, labels: [], members: [], items: [item()], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
  render("TK-7");
  await settle();
  // Archived project: the whole panel is read-only, with the project's banner.
  expect(document.querySelector('[role="dialog"] [data-archived-banner]')?.textContent).toContain("Proyek ini diarsipkan.");
  expect(document.querySelector('[role="dialog"] textarea')).toBeNull();
  openMenu();
  expect(menuItem("Arsipkan")).toBeUndefined();
  expect(menuItem("Hapus task")).toBeUndefined();
  expect(menuItem("Salin tautan")).toBeDefined();
});

test("a refused archive (409) puts the card back and says why in the snackbar", async () => {
  setup([item()]);
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/items/i7/archive" && init?.method === "POST")
      return json({ error: { code: "has_open_subtasks", message: "Selesaikan atau lepaskan sub-task dulu sebelum mengarsipkan." } }, 409);
    if (url === "/api/items/i7") return json({ item: { ...item(), description: null }, comments: [], activity: [] });
    return json({ error: { code: "not_found", message: "x" } }, 404);
  });
  render("TK-7");
  await settle();
  openMenu();
  act(() => menuItem("Arsipkan")!.click());
  expect(sync.getState().items.has("i7")).toBe(false); // optimistic
  await settle();
  expect(sync.getState().items.has("i7")).toBe(true); // rolled back
  const snack = getSnackbar();
  expect(snack?.text).toBe("Selesaikan atau lepaskan sub-task dulu sebelum mengarsipkan.");
  expect(snack?.action).toBeUndefined();
  expect(snack?.statusId).toBe("s-done");
});
