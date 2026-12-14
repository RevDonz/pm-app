// "Halaman umum": the pages screens at /pages, on the hidden project of the api, and the sidebar's way there.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import GeneralPagesLayout from "@/app/(app)/pages/layout";
import { Sidebar } from "@/components/shell/Sidebar";
import { GENERAL_PROJECT, takeNewPage } from "@/lib/pages";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { PageMeta, Snapshot, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { AccessRevokedDialog } from "./AccessRevokedDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ push: vi.fn(), sync: null as unknown, opened: [] as string[] }));
vi.mock("next/navigation", () => ({ useSelectedLayoutSegment: () => null, useRouter: () => ({ push: h.push }), usePathname: () => "/pages" }));
vi.mock("next/link", () => ({
  default: ({ href, children, onNavigate, prefetch, ...rest }: { href: string; children: ReactNode; onNavigate?: unknown; prefetch?: boolean }) => {
    void onNavigate;
    void prefetch;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));
vi.mock("@/lib/sync/useProject", () => ({
  useProject: (id: string) => {
    h.opened.push(id);
    const sync = h.sync as ProjectSync;
    return { ...useSyncExternalStore(sync.subscribe, sync.getState, sync.getState), sync, presence: [], setOpenItem: () => {} };
  },
}));
vi.mock("@/lib/sync/socket", () => ({ openProject: () => h.sync, retryProject: () => {} }));
vi.mock("@/lib/sync/notifications", () => ({ useNotifications: () => ({ unreadCount: 0 }) }));
vi.mock("@/components/palette/PaletteProvider", () => ({ usePalette: () => ({ open: () => {} }) }));
vi.mock("@/components/shell/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/shell/UserMenu", () => ({ UserMenu: () => null }));

const me = { id: "u-me", email: "m@x.test", name: "Saya", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
const page: PageMeta = {
  id: "pg1", project_id: GENERAL_PROJECT.id, parent_id: null, title: "Notulen", sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u-me", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null,
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let posts: string[];

beforeEach(() => {
  h.push.mockReset();
  h.opened = [];
  window.matchMedia = ((q: string) => ({ matches: /min-width: 1280px/.test(q), addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  sync = new ProjectSync(GENERAL_PROJECT.id, "u-me");
  h.sync = sync;
  posts = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    if (init.method === "POST") {
      posts.push(url);
      return Promise.resolve(json({ page: { ...page, id: "pg-new", title: "" } }, 201));
    }
    return Promise.resolve(json(url.endsWith("/trash") ? { pages: [] } : []));
  });
  window.history.replaceState(null, "", "/pages");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  takeNewPage(null);
});

const load = (pages: PageMeta[]) =>
  act(() => sync.setSnapshot({ project: { ...GENERAL_PROJECT, key: "HALUMUM" }, statuses: [], labels: [], members: [], items: [], pages, seq: 1, protocol: 4 } as unknown as Snapshot));
const render = (node: ReactNode) =>
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <UserProvider value={me}>{node}</UserProvider>
      </QueryClientProvider>,
    ),
  );
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 10)));
};
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!;
const hrefs = () => [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));

describe("/pages", () => {
  test("lists the general pages with clean addresses, without a project around them", async () => {
    render(<GeneralPagesLayout>{null}</GeneralPagesLayout>);
    load([page]);
    await settle();
    expect(h.opened).toContain(GENERAL_PROJECT.id);
    expect(document.querySelector("h1")?.textContent).toBe("Halaman umum");
    expect(document.body.textContent).toContain("untuk semua anggota");
    expect(hrefs()).toContain("/pages/pg1");
    expect(hrefs().some((x) => x?.startsWith("/p/"))).toBe(false);
  });

  test("Halaman baru writes into the hidden project and opens /pages/{id}", async () => {
    render(<GeneralPagesLayout>{null}</GeneralPagesLayout>);
    load([]);
    await settle();
    await act(async () => button("Halaman baru").click());
    await settle();
    expect(posts).toEqual([`/api/projects/${GENERAL_PROJECT.id}/pages`]);
    expect(h.push).toHaveBeenCalledWith("/pages/pg-new");
  });
});

describe("sidebar", () => {
  test("Halaman leads to /pages; Halaman baru writes without choosing a project", async () => {
    const onNavigate = vi.fn();
    render(<Sidebar onNavigate={onNavigate} />);
    await settle();
    const link = [...document.querySelectorAll("a")].find((a) => a.getAttribute("href") === "/pages")!;
    expect(link.textContent).toBe("Halaman");
    expect(link.getAttribute("aria-current")).toBe("page");
    // Nothing is opened just by having the sidebar.
    expect(h.opened).toEqual([]);
    await act(async () => button("Halaman baru").click());
    await settle();
    expect(posts).toEqual([`/api/projects/${GENERAL_PROJECT.id}/pages`]);
    expect(h.push).toHaveBeenCalledWith("/pages/pg-new");
    expect(onNavigate).toHaveBeenCalled();
    expect(takeNewPage("pg-new")).toBe(true);
  });
});

test("a general page that is taken away leads back to the list, not to a project", async () => {
  render(<AccessRevokedDialog projectHref="" text={null} />);
  await settle();
  await act(async () => button("Kembali ke daftar").click());
  expect(h.push).toHaveBeenCalledWith("/pages");
});
