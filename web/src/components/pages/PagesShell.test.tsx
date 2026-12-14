import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RouteProjectContext } from "@/components/project/routeProject";
import { takeNewPage } from "@/lib/pages";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { PresenceUser } from "@/lib/sync/socket";
import type { PageMeta, Project, Snapshot, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { PagesShell } from "./PagesShell";
import { usePagesShell } from "./pagesShellContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ segment: null as string | null, push: vi.fn(), sync: null as unknown, presence: [] as unknown[], retry: vi.fn() }));
vi.mock("next/navigation", () => ({
  useSelectedLayoutSegment: () => h.segment,
  useRouter: () => ({ push: h.push }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, onNavigate, prefetch, ...rest }: { href: string; children: React.ReactNode; onNavigate?: unknown; prefetch?: boolean }) => {
    void onNavigate;
    return (
      <a href={href} data-prefetch={String(prefetch)} {...rest}>
        {children}
      </a>
    );
  },
}));
vi.mock("@/lib/sync/useProject", () => ({
  useProject: () => {
    const sync = h.sync as ProjectSync;
    const st = useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
    return { ...st, sync, presence: h.presence as PresenceUser[], setOpenItem: () => {} };
  },
}));
vi.mock("@/lib/sync/socket", () => ({ retryProject: h.retry }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const me = { id: "u-me", email: "m@x.test", name: "Saya", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
const page = (id: string, over: Partial<PageMeta> = {}): PageMeta => ({
  id, project_id: "p1", parent_id: null, title: `Halaman ${id}`, sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u-me", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null, ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refused = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let width: number;
let seq: number;
let answer: (url: string, init: RequestInit) => Response | Promise<Response>;
let calls: { url: string; method: string; body: unknown; cmid: string | null }[];

beforeEach(() => {
  h.segment = null;
  h.presence = [];
  h.push.mockReset();
  h.retry.mockReset();
  width = 1440;
  window.matchMedia = ((q: string) => {
    const min = /min-width: (\d+)px/.exec(q);
    const max = /max-width: (\d+)px/.exec(q);
    return { matches: (!min || width >= Number(min[1])) && (!max || width <= Number(max[1])), addEventListener: () => {}, removeEventListener: () => {} };
  }) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
  sync = new ProjectSync("p1", "u-me");
  h.sync = sync;
  calls = [];
  answer = (url) => (url.endsWith("/trash") ? json({ pages: [] }) : refused(404, "not_found", "x"));
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method !== "GET") calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined, cmid: new Headers(init.headers).get("X-Client-Mutation-Id") });
    return Promise.resolve(answer(url, init));
  });
  window.history.replaceState(null, "", "/p/BIL/pages");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  await new Promise((r) => setTimeout(r, 40)); // a closing menu or dialog gives the focus back a moment later
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  takeNewPage(null);
});

function load(pages: PageMeta[], over: Partial<Snapshot> = {}) {
  seq = 1;
  act(() =>
    sync.setSnapshot({ project, statuses: [], labels: [], members: [{ id: "u-me", name: "Saya" }, { id: "u2", name: "Budi" }], items: [], pages, seq, protocol: 4, ...over } as unknown as Snapshot),
  );
}
/** An event of the stream, anyone's (default: Budi's). */
function event(type: string, p: Partial<PageMeta> & { id: string }, cmid: string | null = null, actor = "u2") {
  act(() => sync.onEvent({ seq: ++seq, type, entity_id: p.id, version: p.version ?? null, client_mutation_id: cmid, actor_user_id: actor, payload: p } as never));
}
function render({ archived = false, user = me, child }: { archived?: boolean; user?: User; child?: React.ReactNode } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={user}>
          <RouteProjectContext.Provider value={{ project, archived }}>
            <main>
              <PagesShell>{child ?? <p data-child>isi</p>}</PagesShell>
            </main>
          </RouteProjectContext.Provider>
        </UserProvider>
      </QueryClientProvider>,
    ),
  );
}
async function settle(ms = 0) {
  await act(async () => await new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 20)));
}
const buttons = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === name);
const titles = () => [...document.querySelectorAll("[data-page-row] a")].map((a) => a.textContent);
const menuOf = (id: string) => document.querySelector<HTMLElement>(`[data-page-menu="${id}"]`)!;
const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.startsWith(name))!;
async function choose(id: string, name: string) {
  await act(async () => {
    menuOf(id).focus();
    menuOf(id).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => item(name).click());
}
/** The delete dialog's Hapus. */
const confirmDelete = () => act(async () => buttons("Hapus")[0].click());
async function removePage(id: string) {
  await choose(id, "Hapus");
  await confirmDelete();
}
const three = () => [page("a", { sort_key: "a0" }), page("b", { sort_key: "a1" }), page("c", { sort_key: "a2" })];

describe("states", () => {
  test("loading: heading, subtitle and six skeleton rows; failed: 'Halaman tidak bisa dimuat.' with a retry", () => {
    render();
    expect(host.querySelector("h2")?.textContent).toBe("Halaman");
    expect(host.textContent).toContain("Catatan rapat, spesifikasi, dan panduan tim. Diedit bersama secara langsung.");
    expect(host.querySelectorAll("[data-skeleton-row]")).toHaveLength(6);
    expect(buttons("Halaman baru")).toHaveLength(0);
    act(() => {
      sync.beginResync();
      sync.markError();
    });
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Halaman tidak bisa dimuat.");
    act(() => buttons("Coba lagi")[0].click());
    expect(h.retry).toHaveBeenCalledWith("p1");
  });

  test("empty: the copy with one Halaman baru, no search, no split", () => {
    render();
    load([]);
    expect(host.textContent).toContain("Belum ada halaman. Tulis catatan rapat, spesifikasi, atau panduan tim di sini.");
    expect(buttons("Halaman baru")).toHaveLength(1);
    expect(host.querySelector("input[type=search]")).toBeNull();
    expect(host.textContent).not.toContain("Pilih halaman di kiri");
  });

  test("access taken away with a page open: the page stays (its text may exist only there); the list says why", () => {
    h.segment = "a";
    render();
    load([page("a")]);
    const child = host.querySelector("[data-child]");
    act(() => sync.markForbidden());
    expect(host.querySelector("[data-child]")).toBe(child);
    expect(host.querySelector('aside [role="alert"]')!.textContent).toBe("Anda tidak lagi punya akses ke proyek ini");
    h.segment = null;
    render();
    expect(host.querySelector("[data-child]")).toBeNull();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Anda tidak lagi punya akses ke proyek ini");
  });

  test("an api without pages (protocol 3): 'Halaman belum tersedia.'", () => {
    render();
    load([], { pages: undefined, protocol: 3 });
    expect(host.textContent).toContain("Halaman belum tersedia.");
    expect(buttons("Halaman baru")).toHaveLength(0);
  });

  test("search filters titles at once; no match points to Ctrl K", () => {
    render();
    load([page("a", { title: "Notulen" }), page("b", { title: "Spesifikasi", sort_key: "a1" })]);
    const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
    expect(host.querySelector(`label[for="${input.id}"]`)?.textContent).toBe("Cari halaman");
    const type = (v: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    type("spes");
    expect(titles()).toEqual(["Spesifikasi"]);
    type("gaji");
    expect(host.querySelector("[data-pages-list] [role=status]")?.textContent).toBe('Tidak ada halaman berjudul "gaji". Cari isi halaman lewat Ctrl K.');
  });

  test("on a phone the no-match copy names the search icon, not Ctrl K", () => {
    width = 390;
    render();
    load([page("a")]);
    const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "gaji");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector("[data-pages-list] [role=status]")?.textContent).toBe('Tidak ada halaman berjudul "gaji". Cari isi halaman lewat ikon cari di atas.');
  });

  test.each([390, 1024, 1440])("%i px, a page open, the snapshot failed: one 'Halaman tidak bisa dimuat.' with Coba lagi, the page stays mounted", (w) => {
    width = w;
    h.segment = "b";
    render();
    expect(buttons("Coba lagi")).toHaveLength(0);
    act(() => {
      sync.beginResync();
      sync.markError();
    });
    expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Halaman tidak bisa dimuat.");
    act(() => buttons("Coba lagi")[0].click());
    expect(h.retry).toHaveBeenCalledWith("p1");
    expect(host.querySelector("[data-child]")).not.toBeNull();
  });

  test("archived project: no Halaman baru, no writing menu items", () => {
    render({ archived: true });
    load([page("a")]);
    expect(buttons("Halaman baru")).toHaveLength(0);
    expect(document.querySelector("[data-page-menu]")).toBeNull();
    expect(host.textContent).toContain("Pilih halaman di kiri.");
    load([]);
    expect(buttons("Halaman baru")).toHaveLength(0);
  });

  test("'Sampah (2)' links to the trash while it has rows and follows deletes", async () => {
    let n = 0;
    answer = (url) => (url === "/api/projects/p1/pages/trash" ? json({ pages: Array.from({ length: n }, (_, i) => page(`t${i}`)) }) : refused(404, "x", "x"));
    render();
    load([page("a")]);
    await settle();
    expect(host.textContent).not.toContain("Sampah");
    n = 2;
    event("page.deleted", { id: "a", version: 2 });
    await settle(350);
    const link = [...host.querySelectorAll("a")].find((a) => a.textContent === "Sampah (2)");
    expect(link?.getAttribute("href")).toBe("/p/BIL/pages/trash");
  });
});

describe("layout (P24)", () => {
  test("1280 px and up: the list beside the content; nothing open shows the hint with Halaman baru", () => {
    width = 1280;
    render();
    load(three());
    expect(host.textContent).toContain("Pilih halaman di kiri, atau buat yang baru.");
    expect(buttons("Halaman baru")).toHaveLength(2);
    expect(host.querySelector("[data-child]")).toBeNull();
    h.segment = "b";
    render();
    expect(host.querySelector("[data-child]")).not.toBeNull();
    expect(titles()).toHaveLength(3);
    expect(host.querySelector("a[aria-current=page]")?.textContent).toBe("Halaman b");
  });

  test("768–1279 px: an open page is full width, the list in a drawer 'Daftar halaman'", () => {
    width = 1024;
    h.segment = "b";
    render();
    load(three());
    expect(titles()).toEqual([]);
    act(() => buttons("Daftar halaman")[0].click());
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("Daftar halaman");
    expect(document.querySelector("[role=dialog]")?.textContent).not.toContain("Catatan rapat");
    expect(titles()).toHaveLength(3);
  });

  test("the drawer closes when another page opens, and stays closed on the way back", () => {
    width = 1024;
    h.segment = "b";
    render();
    load(three());
    act(() => buttons("Daftar halaman")[0].click());
    h.segment = "c";
    render();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    h.segment = "b";
    render();
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  test("below 768 px: the list and an open page are two screens; a link leads back", () => {
    width = 390;
    render();
    load(three());
    expect(titles()).toHaveLength(3);
    expect(host.textContent).not.toContain("Pilih halaman di kiri");
    h.segment = "b";
    render();
    expect(titles()).toEqual([]);
    const back = [...host.querySelectorAll("a")].find((a) => a.textContent === "Halaman");
    expect(back?.getAttribute("href")).toBe("/p/BIL/pages");
    expect(host.querySelector("[data-child]")).not.toBeNull();
  });
});

describe("writes", () => {
  test("Halaman baru creates a page without a title, puts it in the store and opens it as new", async () => {
    answer = (url, init) => (init.method === "POST" ? json({ page: page("n", { title: "", sort_key: "a3" }) }, 201) : json({ pages: [] }));
    render();
    load(three());
    act(() => {
      buttons("Halaman baru")[0].click();
      buttons("Halaman baru")[0].click(); // a double click makes one page
    });
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "/api/projects/p1/pages", method: "POST", body: { title: "" } });
    expect(h.push).toHaveBeenCalledWith("/p/BIL/pages/n");
    expect(titles()).toEqual(["Halaman a", "Halaman b", "Halaman c", "Tanpa judul"]);
    expect(takeNewPage("n")).toBe(true);
    expect(takeNewPage("n")).toBe(false);
    // The echo adds nothing.
    event("page.created", page("n", { title: "" }), calls[0].cmid, "u-me");
    expect(titles()).toHaveLength(4);
  });

  test("a refused create says why and keeps the focus on the button", async () => {
    answer = (_, init) => (init.method === "POST" ? refused(409, "too_many_pages", "Maksimal 1000 halaman per proyek.") : json({ pages: [] }));
    render();
    load(three());
    buttons("Halaman baru")[0].focus();
    act(() => buttons("Halaman baru")[0].click());
    await settle();
    expect(getSnackbar()?.text).toBe("Maksimal 1000 halaman per proyek.");
    expect(h.push).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttons("Halaman baru")[0]);
  });

  test("someone who left the tab while the page was being made is not pulled back", async () => {
    answer = (_, init) => (init.method === "POST" ? json({ page: page("n") }, 201) : json({ pages: [] }));
    render();
    load(three());
    act(() => buttons("Halaman baru")[0].click());
    window.history.replaceState(null, "", "/p/BIL/archive");
    await settle();
    expect(h.push).not.toHaveBeenCalled();
  });

  test("Sub-halaman baru creates under the page and opens a collapsed one", async () => {
    answer = (_, init) => (init.method === "POST" ? json({ page: page("n", { parent_id: "a", title: "" }) }, 201) : json({ pages: [] }));
    render();
    load([...three(), page("a1", { parent_id: "a" })]);
    act(() => document.querySelector<HTMLElement>('[data-page-row="a"] button[aria-expanded]')!.click());
    expect(titles()).toHaveLength(3);
    await choose("a", "Sub-halaman baru");
    await settle();
    expect(calls[0].body).toEqual({ title: "", parent_id: "a" });
    expect(titles()).toEqual(["Halaman a", "Halaman a1", "Tanpa judul", "Halaman b", "Halaman c"]);
  });

  test("Turunkan shows at once, sends after_id with one mutation id, and stays after the answer and the echo", async () => {
    let done!: (r: Response) => void;
    answer = (_, init) => (init.method === "PATCH" ? new Promise<Response>((r) => (done = r)) : json({ pages: [] }));
    render();
    load(three());
    await choose("a", "Turunkan");
    expect(titles()).toEqual(["Halaman b", "Halaman a", "Halaman c"]);
    expect(host.querySelector("[data-pages-announce]")?.textContent).toBe("Halaman a sekarang di posisi 2 dari 3.");
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "/api/pages/a", method: "PATCH", body: { after_id: "b" } });
    // A colleague's rename meanwhile is kept.
    event("page.updated", page("a", { title: "Baru", version: 2 }));
    expect(titles()).toEqual(["Halaman b", "Baru", "Halaman c"]);
    done(json({ page: page("a", { title: "Baru", sort_key: "a1V", version: 3 }) }));
    await settle();
    expect(titles()).toEqual(["Halaman b", "Baru", "Halaman c"]);
    expect(sync.pendingCount).toBe(0);
  });

  test("a refused reorder goes back visibly with a snackbar; the next one is still sent, in order", async () => {
    const answers = [refused(422, "invalid_position", "Posisi halaman tidak valid."), json({ page: page("c", { sort_key: "a0V", version: 2 }) })];
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    answer = async (_, init) => {
      if (init.method !== "PATCH") return json({ pages: [] });
      await gate;
      return answers.shift()!;
    };
    render();
    load(three());
    await choose("a", "Turunkan");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    await choose("c", "Naikkan"); // between b and a, as shown
    expect(titles()).toEqual(["Halaman b", "Halaman c", "Halaman a"]);
    await settle();
    expect(calls).toHaveLength(1); // waits for the move before it
    free();
    await settle();
    expect(calls.map((c) => [c.url, c.body])).toEqual([
      ["/api/pages/a", { after_id: "b" }],
      ["/api/pages/c", { after_id: "b" }],
    ]);
    expect(getSnackbar()?.text).toBe("Posisi halaman tidak valid.");
    expect(titles()).toEqual(["Halaman a", "Halaman c", "Halaman b"]);
  });

  test("no answer: the order goes back and the snackbar names the page", async () => {
    answer = (_, init) => {
      if (init.method === "PATCH") throw new TypeError("network");
      return json({ pages: [] });
    };
    render();
    load(three());
    await choose("a", "Turunkan");
    await settle();
    expect(titles()).toEqual(["Halaman a", "Halaman b", "Halaman c"]);
    expect(getSnackbar()?.text).toBe('"Halaman a" tidak bisa dipindah. Coba lagi.');
    expect(host.querySelector("[data-pages-announce]")?.textContent).toBe("");
  });

  test("Pindahkan ke… puts the page last under the chosen one and the focus on its ⋯", async () => {
    answer = (_, init) => (init.method === "PATCH" ? json({ page: page("c", { parent_id: "a", sort_key: "a1", version: 2 }) }) : json({ pages: [] }));
    render();
    load([...three(), page("a1", { parent_id: "a" })]);
    await choose("c", "Pindahkan ke…");
    const dialog = document.querySelector("[role=dialog]")!;
    const targets = [...dialog.querySelectorAll<HTMLButtonElement>("[data-move-target]")];
    expect(targets.map((t) => t.textContent)).toEqual(["Tingkat atassekarang", "Halaman a", "Halaman b"]);
    expect(document.activeElement).toBe(targets[1]); // the first it can go to
    expect(dialog.textContent).not.toContain("tidak bisa dijadikan sub-halaman");
    act(() => targets[1].click());
    await settle();
    expect(calls[0]).toMatchObject({ url: "/api/pages/c", body: { parent_id: "a" } });
    expect(titles()).toEqual(["Halaman a", "Halaman a1", "Halaman c", "Halaman b"]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(document.activeElement).toBe(menuOf("c"));
  });

  test("Pindahkan ke… for a page with sub-pages explains why only the top level is there", async () => {
    render();
    load([...three(), page("a1", { parent_id: "a" })]);
    await choose("a", "Pindahkan ke…");
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.querySelectorAll("[data-move-target]")).toHaveLength(1);
    expect(dialog.textContent).toContain("Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman.");
  });

  test("Pindahkan ke… closes when the page is deleted elsewhere and does not come back with it", async () => {
    render();
    load(three());
    await choose("c", "Pindahkan ke…");
    event("page.deleted", { id: "c", version: 2 });
    expect(document.querySelector("[role=dialog]")).toBeNull();
    event("page.restored", page("c", { version: 3, sort_key: "a2" }));
    expect(titles()).toHaveLength(3);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  test("Hapus hides the page with its sub-pages, focuses the next row, and Urungkan restores it", async () => {
    answer = (_, init) =>
      init.method === "DELETE" ? new Response(null, { status: 204 }) : init.method === "POST" ? json({ page: page("a", { version: 3 }), moved_to_top: false }) : json({ pages: [] });
    render();
    load([...three(), page("a1", { parent_id: "a" })]);
    await removePage("a");
    expect(titles()).toEqual(["Halaman b", "Halaman c"]);
    await settle();
    expect(document.activeElement).toBe(menuOf("b"));
    expect(calls[0]).toMatchObject({ url: "/api/pages/a", method: "DELETE" });
    expect(getSnackbar()?.text).toBe('"Halaman a" dipindah ke Sampah.');
    expect(getSnackbar()?.action?.label).toBe("Urungkan");
    event("page.deleted", { id: "a", version: 2 }, calls[0].cmid, "u-me");
    act(() => getSnackbar()!.action!.run());
    await settle();
    expect(calls[1]).toMatchObject({ url: "/api/pages/a/restore", method: "POST" });
    expect(titles()).toContain("Halaman a");
  });

  test("deleting the last page focuses Halaman baru; a refused delete brings the page back", async () => {
    answer = (_, init) => (init.method === "DELETE" ? refused(403, "forbidden", "Hanya pembuat halaman atau admin yang bisa menghapusnya.") : json({ pages: [] }));
    render();
    load([page("a")]);
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    const late = answer;
    answer = async (u, i) => {
      if (i.method === "DELETE") await gate;
      return late(u, i);
    };
    await removePage("a");
    await settle();
    expect(titles()).toEqual([]);
    expect(document.activeElement).toBe(buttons("Halaman baru")[0]);
    free();
    await settle();
    expect(titles()).toEqual(["Halaman a"]);
    expect(getSnackbar()?.text).toBe("Hanya pembuat halaman atau admin yang bisa menghapusnya.");
    expect(document.activeElement).not.toBe(document.body);
  });

  test("the page stays gone when no echo comes (the socket is down)", async () => {
    answer = (_, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : json({ pages: [] }));
    render();
    load(three());
    await removePage("a");
    await settle();
    expect(sync.pendingCount).toBe(0); // nothing waits for an echo that could expire
    expect(titles()).toEqual(["Halaman b", "Halaman c"]);
  });

  test("Hapus waits for the page's move still on its way", async () => {
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    answer = async (_, init) => {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (init.method !== "PATCH") return json({ pages: [] });
      await gate;
      return json({ page: page("a", { sort_key: "a1V", version: 2 }) });
    };
    render();
    load(three());
    await choose("a", "Turunkan");
    await settle();
    await act(async () => item("Hapus").click());
    await confirmDelete();
    expect(titles()).toEqual(["Halaman b", "Halaman c"]); // hidden at once
    await settle();
    expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
    free();
    await settle();
    expect(calls.map((c) => c.method)).toEqual(["PATCH", "DELETE"]);
    expect(titles()).toEqual(["Halaman b", "Halaman c"]);
  });

  test("deleting the open page (or its parent) goes back to the list once it is gone", async () => {
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    answer = async (_, init) => {
      if (init.method !== "DELETE") return json({ pages: [] });
      await gate;
      return new Response(null, { status: 204 });
    };
    h.segment = "a1";
    render();
    load([...three(), page("a1", { parent_id: "a" })]);
    await removePage("a");
    await settle();
    expect(titles()).toHaveLength(4); // still open: it is not taken away before the api agrees
    expect(h.push).not.toHaveBeenCalled();
    await removePage("a"); // asked twice, sent once
    free();
    await settle();
    expect(calls).toHaveLength(1);
    expect(h.push).toHaveBeenCalledWith("/p/BIL/pages");
    expect(titles()).toEqual(["Halaman b", "Halaman c"]);
    expect(document.activeElement).toBe(menuOf("b"));
  });

  test("someone who left the tab while the open page was being deleted is not pulled back", async () => {
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    answer = async (_, init) => {
      if (init.method !== "DELETE") return json({ pages: [] });
      await gate;
      return new Response(null, { status: 204 });
    };
    h.segment = "a";
    render();
    load(three());
    await removePage("a");
    act(() => root.render(null));
    free();
    await settle();
    expect(calls).toHaveLength(1);
    expect(h.push).not.toHaveBeenCalled();
  });

  test("someone who opened another page while the open one was being deleted keeps it, and the focus", async () => {
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    answer = async (_, init) => {
      if (init.method !== "DELETE") return json({ pages: [] });
      await gate;
      return new Response(null, { status: 204 });
    };
    h.segment = "a";
    render();
    load(three());
    await removePage("a");
    await settle();
    h.segment = "c";
    render();
    const search = host.querySelector<HTMLInputElement>("input[type=search]")!;
    search.focus(); // stands in for the other page's title
    free();
    await settle();
    expect(titles()).toEqual(["Halaman b", "Halaman c"]);
    expect(h.push).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(search);
  });

  test("a late answer to Hapus does not take out a page someone restored meanwhile", async () => {
    let free!: () => void;
    const gate = new Promise<void>((r) => (free = r));
    answer = async (_, init) => {
      if (init.method !== "DELETE") return json({ pages: [] });
      await gate;
      return new Response(null, { status: 204 });
    };
    render();
    load(three());
    await removePage("a");
    await settle();
    event("page.deleted", { id: "a", version: 2 }, calls[0].cmid, "u-me");
    event("page.restored", page("a", { version: 3 }));
    free();
    await settle();
    expect(titles()).toEqual(["Halaman a", "Halaman b", "Halaman c"]);
  });

  test("a refused delete of the open page leaves the user on it", async () => {
    answer = (_, init) => (init.method === "DELETE" ? refused(403, "forbidden", "Hanya pembuat halaman atau admin yang bisa menghapusnya.") : json({ pages: [] }));
    h.segment = "a";
    render();
    load(three());
    await removePage("a");
    await settle();
    expect(getSnackbar()?.text).toBe("Hanya pembuat halaman atau admin yang bisa menghapusnya.");
    expect(h.push).not.toHaveBeenCalled();
    expect(titles()).toHaveLength(3);
    expect(host.querySelector("[data-child]")).not.toBeNull();
  });

  test("nothing is written while the store reloads", async () => {
    render();
    load(three());
    act(() => sync.beginResync());
    await choose("a", "Turunkan");
    await settle();
    expect(calls).toEqual([]);
    expect(getSnackbar()?.text).toBe("Halaman sedang disinkronkan, coba lagi.");
  });

  test("Hapus asks first: the dialog counts the sub-pages and names who has them open; Batal goes back to the ⋯", async () => {
    render();
    load([...three(), page("a1", { parent_id: "a" })], { members: [{ id: "u-me", name: "Saya" }, { id: "u2", name: "Budi" }, { id: "u3", name: "Sari" }] as never });
    h.presence = [{ user_id: "u2", page_id: "a" }, { user_id: "u3", page_id: "a1" }, { user_id: "u-me", page_id: "a" }];
    render();
    await choose("a", "Hapus");
    await settle();
    const dialog = document.querySelector("[role=dialog]")!;
    expect(dialog.textContent).toContain('Hapus halaman "Halaman a"?');
    expect(dialog.textContent).toContain("Halaman ini dan 1 sub-halamannya dipindah ke Sampah dan bisa dipulihkan selama 30 hari.");
    expect(dialog.querySelector("[data-delete-people]")?.textContent).toBe("Budi sedang membuka halaman ini. Sari sedang membuka sub-halamannya.");
    expect(document.activeElement).toBe(buttons("Batal")[0]);
    act(() => buttons("Batal")[0].click());
    await settle();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(calls).toEqual([]);
    expect(titles()).toHaveLength(4);
    expect(document.activeElement).toBe(menuOf("a"));
  });

  test("the delete dialog closes when the page goes, or the project is archived, and does not come back", async () => {
    render();
    load(three());
    await choose("a", "Hapus");
    event("page.deleted", { id: "a", version: 2 });
    await settle();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    event("page.restored", page("a", { version: 3 }));
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await choose("a", "Hapus");
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
    render({ archived: true });
    expect(document.querySelector("[role=dialog]")).toBeNull();
    render();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(calls).toEqual([]);
  });

  test("Urungkan of a sub-page whose parent went to the trash meanwhile says where it went", async () => {
    answer = (_, init) =>
      init.method === "DELETE" ? new Response(null, { status: 204 }) : init.method === "POST" ? json({ page: page("a1", { version: 3, sort_key: "a3" }), moved_to_top: true }) : json({ pages: [] });
    render();
    load([...three(), page("a1", { parent_id: "a" })]);
    await removePage("a1");
    await settle();
    event("page.deleted", { id: "a1", version: 2 }, calls[0].cmid, "u-me");
    event("page.deleted", { id: "a", version: 2 });
    act(() => getSnackbar()!.action!.run());
    await settle();
    expect(titles()).toEqual(["Halaman b", "Halaman c", "Halaman a1"]);
    expect(getSnackbar()?.text).toBe('"Halaman a1" dipulihkan ke tingkat atas karena induknya masih di Sampah.');
  });

  test("Urungkan twice restores once; a page purged meanwhile is said to be gone; the focus is never nowhere", async () => {
    answer = (_, init) =>
      init.method === "DELETE" ? new Response(null, { status: 204 }) : init.method === "POST" ? refused(404, "page_not_found", "Halaman tidak ditemukan.") : json({ pages: [] });
    render();
    load([page("a")]);
    await removePage("a");
    await settle();
    const undo = getSnackbar()!.action!.run;
    act(() => {
      undo();
      undo();
    });
    await settle();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(getSnackbar()?.text).toBe('"Halaman a" sudah tidak ada di Sampah.');

    // The empty list's Halaman baru holds the focus and goes when the page comes back.
    answer = (_, init) => (init.method === "POST" ? json({ page: page("a", { version: 5 }), moved_to_top: false }) : json({ pages: [] }));
    expect(document.activeElement).toBe(buttons("Halaman baru")[0]);
    act(() => undo());
    await settle();
    expect(titles()).toEqual(["Halaman a"]);
    expect(document.activeElement).toBe(menuOf("a"));
  });

  test("the page beside the list can ask for the same dialog; the focus goes back where it says", async () => {
    h.segment = "a";
    answer = (_, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : json({ pages: [] }));
    function Editor() {
      const { askDelete } = usePagesShell();
      return (
        <button type="button" data-editor-menu onClick={() => askDelete(page("a"), "[data-editor-menu]")}>
          ⋯
        </button>
      );
    }
    width = 390;
    render({ child: <Editor /> });
    load(three());
    const menu = host.querySelector<HTMLElement>("[data-editor-menu]")!;
    act(() => menu.click());
    act(() => buttons("Batal")[0].click());
    await settle();
    expect(document.activeElement).toBe(menu);
    act(() => menu.click());
    await confirmDelete();
    await settle();
    expect(calls[0]).toMatchObject({ url: "/api/pages/a", method: "DELETE" });
    expect(h.push).toHaveBeenCalledWith("/p/BIL/pages");
  });
});
