import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar } from "@/lib/snackbar";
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

// --- T31 fix round 1: the intake variant of the panel (spec §5.5).
const cycles = [{ id: "c1", project_id: "p1", name: "Sprint 12", goal: null, start_date: "2026-12-01", end_date: "2999-12-31", version: 1, created_at: "" }];
const modules = [{ id: "m1", project_id: "p1", name: "Kasir", description: null, lead_user_id: null, status: "active", start_date: null, target_date: null, version: 1, created_at: "" }];
const labels = () => [...document.querySelectorAll('[role="dialog"] label, [role="dialog"] dt, [role="dialog"] h3, [role="dialog"] span, [role="dialog"] p')].map((e) => e.textContent?.trim());

test("an intake request shows its state chip and no Siklus, Modul, Sub-task or Relasi; a board task shows Siklus and Modul", async () => {
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items: [], intake: [item({ intake_state: "pending", status_id: "s-todo" })], relations: [], cycles, modules, seq: 1, protocol: 3 } as unknown as Snapshot);
  render("TK-7");
  await settle();
  expect(document.querySelector("[data-intake-chip]")?.textContent).toBe("Menunggu disaring");
  const seen = labels();
  for (const hidden of ["Siklus (sprint)", "Modul", "Sub-task", "Relasi"]) expect(seen, hidden).not.toContain(hidden);
  act(() => root.unmount());

  root = createRoot(host);
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items: [item({ status_id: "s-todo" })], relations: [], cycles, modules, seq: 1, protocol: 3 } as unknown as Snapshot);
  render("TK-7");
  await settle();
  expect(document.querySelector("[data-intake-chip]")).toBeNull();
  const board = labels();
  expect(board).toContain("Siklus (sprint)");
  expect(board).toContain("Modul");
});
