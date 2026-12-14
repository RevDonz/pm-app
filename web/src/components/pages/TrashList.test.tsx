import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RouteProjectContext } from "@/components/project/routeProject";
import { pageTrashKey } from "@/lib/pages";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Project, Snapshot, TrashedPage, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { TrashList } from "./TrashList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ sync: null as unknown }));
vi.mock("@/lib/sync/useProject", () => ({
  useProject: () => {
    const sync = h.sync as ProjectSync;
    return { ...useSyncExternalStore(sync.subscribe, sync.getState, sync.getState), sync, presence: [] };
  },
}));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const me = { id: "u-me", name: "Saya", role: "member" } as User;
/** A row of GET /api/projects/{id}/pages/trash (pages.TrashedMeta). */
const trashed = (id: string, over: Partial<TrashedPage> = {}): TrashedPage => ({
  id, project_id: "p1", parent_id: null, title: `Halaman ${id}`, sort_key: "a0", version: 2, content_rev: 0, has_content: false,
  created_by: "u2", created_at: "2026-12-01T01:00:00Z", updated_by: "u2", updated_at: "2026-12-01T03:00:00Z", content_updated_by: null, content_updated_at: null,
  deleted_at: "2026-12-03T07:00:00Z", deleted_by: "u2", ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let trash: TrashedPage[];
let calls: string[];
let restore: (id: string) => Response | Promise<Response>;
let list: () => Response | Promise<Response>;

beforeEach(() => {
  sync = new ProjectSync("p1", "u-me");
  h.sync = sync;
  trash = [trashed("a"), trashed("b"), trashed("c")];
  calls = [];
  list = () => json({ pages: trash });
  restore = (id) => {
    const t = trash.find((p) => p.id === id)!;
    trash = trash.filter((p) => p !== t);
    return json({ page: { ...t, version: 3 }, moved_to_top: false });
  };
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    if (init.method !== "POST") return Promise.resolve(list());
    calls.push(url);
    return Promise.resolve(restore(url.split("/").at(-2)!));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const snapshot = () =>
  act(() =>
    sync.setSnapshot({ project, statuses: [], labels: [], members: [{ id: "u-me", name: "Saya" }, { id: "u2", name: "Budi" }], items: [], pages: [], seq: 1, protocol: 4 } as unknown as Snapshot),
  );
async function settle() {
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 20)));
}
async function render({ archived = false, loaded = true, qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }) } = {}) {
  if (loaded) snapshot();
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>
          <RouteProjectContext.Provider value={{ project, archived }}>
            <main>
              <TrashList />
            </main>
          </RouteProjectContext.Provider>
        </UserProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const rows = () => [...host.querySelectorAll("[data-trash-row]")].map((r) => r.querySelector("[data-trash-title]")!.textContent);
const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-trash-row="${id}"] button`)!;

test("trash row shows 'Dihapus 3 Des oleh Budi'; restoring a moved_to_top page shows the top-level snackbar", async () => {
  trash = [trashed("a", { parent_id: "x" }), trashed("b", { title: "", deleted_by: "u-me" }), trashed("c", { deleted_by: null, deleted_at: "2026-12-02T18:00:00Z" }), trashed("d", { deleted_by: "pergi" })];
  await render();
  const notes = [...host.querySelectorAll("[data-trash-row]")].map((r) => r.querySelector("[data-trash-note]")!.textContent);
  expect(notes).toEqual(["Dihapus 3 Des oleh Budi", "Dihapus 3 Des oleh Anda", "Dihapus 3 Des", "Dihapus 3 Des oleh anggota lain"]); // days in WIB
  expect(rows()[1]).toBe("Tanpa judul");
  expect(button("a").getAttribute("aria-label")).toBe("Pulihkan Halaman a");

  restore = () => {
    trash = trash.slice(1);
    return json({ page: { ...trashed("a"), parent_id: null, version: 3 }, moved_to_top: true });
  };
  act(() => button("a").click());
  await settle();
  expect(calls).toEqual(["/api/pages/a/restore"]);
  expect(getSnackbar()?.text).toBe('"Halaman a" dipulihkan ke tingkat atas karena induknya masih di Sampah.');
  expect(rows()).toHaveLength(3);
  expect(sync.getState().pages.get("a")?.parent_id).toBeNull();
});

test("empty and failed states of trash use the spec copy; loading shows three rows", async () => {
  let free!: () => void;
  const gate = new Promise<void>((r) => (free = r));
  list = async () => {
    await gate;
    return json({}, 500);
  };
  await render();
  expect(host.querySelectorAll("[data-skeleton-row]")).toHaveLength(3);
  free();
  await settle();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Sampah tidak bisa dimuat.");
  list = () => json({ pages: [] });
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Coba lagi")!.click());
  await settle();
  expect(host.querySelector("[role=status]")?.textContent).toBe("Sampah kosong.");
});

test("names wait for the members: a skeleton until the project is there", async () => {
  await render({ loaded: false });
  expect(rows()).toEqual([]);
  expect(host.querySelectorAll("[data-skeleton-row]")).toHaveLength(3);
  snapshot();
  expect(rows()).toHaveLength(3);
});

test("a list from half a minute ago shows at once and is asked again", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } }); // as in the app
  qc.setQueryData(pageTrashKey("p1"), [trashed("lama")]);
  await render({ qc });
  expect(rows()).toEqual(["Halaman a", "Halaman b", "Halaman c"]);
});

test("archived project: the rows without Pulihkan", async () => {
  await render({ archived: true });
  expect(rows()).toHaveLength(3);
  expect(host.querySelectorAll("button")).toHaveLength(0);
});

test("the focus goes to the next row, from the last one to the row before, then to the heading; a double click restores once", async () => {
  await render();
  for (const [id, next] of [["b", "c"], ["c", "a"], ["a", null]] as const) {
    button(id).focus();
    act(() => {
      button(id).click();
      button(id).click();
    });
    await settle();
    expect(getSnackbar()?.text).toBe(`"Halaman ${id}" dipulihkan.`);
    expect(document.activeElement).toBe(next ? button(next) : host.querySelector("h2"));
  }
  expect(calls).toEqual(["b", "c", "a"].map((id) => `/api/pages/${id}/restore`));
  expect(host.textContent).toContain("Sampah kosong.");
});

test("a page that is gone for good leaves the list and says so", async () => {
  restore = (id) => {
    trash = trash.filter((p) => p.id !== id);
    return json({ error: { code: "page_not_found", message: "Halaman tidak ditemukan." } }, 404);
  };
  await render();
  act(() => button("a").click());
  await settle();
  expect(getSnackbar()?.text).toBe('"Halaman a" sudah tidak ada di Sampah.');
  expect(rows()).toEqual(["Halaman b", "Halaman c"]);
  expect(document.activeElement).toBe(button("b"));
});

test("a refused or unanswered restore keeps the row, its button and the focus", async () => {
  restore = () => json({ error: { code: "too_many_pages", message: "Maksimal 1000 halaman per proyek." } }, 409);
  await render();
  button("a").focus();
  act(() => button("a").click());
  await settle();
  expect(getSnackbar()?.text).toBe("Maksimal 1000 halaman per proyek.");
  expect(rows()).toHaveLength(3);
  expect(button("a").disabled).toBe(false);
  expect(document.activeElement).toBe(button("a"));
  restore = () => {
    throw new TypeError("network");
  };
  act(() => button("a").click());
  await settle();
  expect(getSnackbar()?.text).toBe('"Halaman a" tidak bisa dipulihkan. Coba lagi.');
});
