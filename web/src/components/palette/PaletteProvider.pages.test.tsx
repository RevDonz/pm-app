import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { takeNewPage } from "@/lib/pages";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { PageMeta, Project, Snapshot } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" } as Project;
const h = vi.hoisted(() => ({ sync: null as unknown, router: { push: vi.fn(), replace: vi.fn() }, params: new URLSearchParams(), path: "/p/BIL" }));
vi.mock("next/navigation", () => ({ usePathname: () => h.path, useSearchParams: () => h.params, useRouter: () => h.router }));
vi.mock("@/lib/queries", async (orig) => ({ ...(await orig<object>()), useProjects: () => ({ data: [project] }) }));
vi.mock("@/lib/user-context", () => ({ useUser: () => ({ id: "u", name: "Ani", theme: "system" }) }));
vi.mock("@/lib/sync/useProject", () => ({
  useProject: () => {
    const sync = h.sync as ProjectSync;
    return { ...sync.getState(), presence: [], sync, setOpenItem: () => {} };
  },
}));

import { PaletteProvider, usePalette, type PaletteApi } from "./PaletteProvider";

const made: PageMeta = {
  id: "n", project_id: "p1", parent_id: null, title: "", sort_key: "a0", version: 1, content_rev: 0, has_content: false, created_by: "u",
  created_at: "2026-12-12T01:00:00Z", updated_by: "u", updated_at: "2026-12-12T01:00:00Z", content_updated_by: null, content_updated_at: null,
};
let host: HTMLDivElement;
let root: Root;
let api: PaletteApi;
let sync: ProjectSync;
let answer: () => Response | Promise<Response>;
let calls: { url: string; body: unknown }[];

function Grab() {
  const p = usePalette();
  useEffect(() => {
    api = p;
  }, [p]);
  return null;
}
async function start(over: object = {}) {
  sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: [], pages: [], seq: 1, protocol: 4, ...over } as unknown as Snapshot);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PaletteProvider>
          <Grab />
        </PaletteProvider>
      </QueryClientProvider>,
    ),
  );
}
const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => await new Promise((r) => setTimeout(r, 10)));
};

beforeEach(() => {
  window.history.replaceState(null, "", "/p/BIL");
  h.path = "/p/BIL";
  Element.prototype.scrollIntoView = () => {};
  h.router.push.mockReset();
  sync = new ProjectSync("p1", "u");
  h.sync = sync;
  calls = [];
  answer = () => new Response(JSON.stringify({ page: made }), { status: 201 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url.startsWith("/api/search")) {
      return new Response(JSON.stringify({ results: [], pages: [{ page: { id: "pg1", title: "Notulen", project_id: "p1" }, project: { id: "p1", key: "BIL", name: "Billing", emoji: "💳" }, match: "title", snippet: null }] }));
    }
    if (init.method !== "POST") return new Response("{}", { status: 404 });
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return answer();
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  act(() => dismissSnackbar());
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  takeNewPage(null);
});

test("G then H runs 'Ke Halaman': /p/KEY/pages", async () => {
  await start();
  act(() => void expect(api.run("go-pages")).toBe(true));
  expect(h.router.push).toHaveBeenCalledWith("/p/BIL/pages");
});

test("'Halaman baru' makes one page, puts it in the store and opens it as new", async () => {
  await start();
  act(() => {
    expect(api.run("new-page")).toBe(true);
    api.run("new-page");
  });
  await settle();
  expect(calls).toEqual([{ url: "/api/projects/p1/pages", body: { title: "" } }]);
  expect(sync.getState().pages.has("n")).toBe(true);
  expect(h.router.push).toHaveBeenCalledWith("/p/BIL/pages/n");
  expect(takeNewPage("n")).toBe(true);
});

test("a refused 'Halaman baru' says why; someone who went elsewhere meanwhile is not pulled back", async () => {
  answer = () => new Response(JSON.stringify({ error: { code: "too_many_pages", message: "Maksimal 1000 halaman per proyek." } }), { status: 409 });
  await start();
  act(() => void api.run("new-page"));
  await settle();
  expect(getSnackbar()?.text).toBe("Maksimal 1000 halaman per proyek.");
  expect(h.router.push).not.toHaveBeenCalled();

  answer = () => new Response(JSON.stringify({ page: made }), { status: 201 });
  act(() => void api.run("new-page"));
  window.history.replaceState(null, "", "/inbox");
  await settle();
  expect(sync.getState().pages.has("n")).toBe(true);
  expect(h.router.push).not.toHaveBeenCalled();
});

test("an archived project offers Ke Halaman but not Halaman baru; an api without pages neither", async () => {
  await start({ project: { ...project, archived_at: "2026-12-11T00:00:00Z" } });
  expect([api.offers("go-pages"), api.offers("new-page")]).toEqual([true, false]);
  await act(async () => root.render(null));
  sync = new ProjectSync("p1", "u");
  h.sync = sync;
  await start({ protocol: 3, pages: undefined });
  expect([api.offers("go-pages"), api.offers("new-page")]).toEqual([false, false]);
});

test("choosing a page opens it; the one already on screen only gets the focus back", async () => {
  await start();
  const opener = document.createElement("button");
  document.body.append(opener);
  const pick = async () => {
    opener.focus();
    act(() => api.open());
    await settle();
    const input = document.querySelector<HTMLInputElement>("[data-palette] input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "notulen");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (let i = 0; i < 50 && !document.querySelector("[data-kind=page]"); i++) await settle(); // the debounce and the answer
    await act(async () => document.querySelector<HTMLElement>("[data-kind=page]")!.click());
    await settle();
  };
  await pick();
  expect(h.router.push).toHaveBeenCalledWith("/p/BIL/pages/pg1");
  h.router.push.mockReset();
  h.path = "/p/BIL/pages/pg1";
  await start();
  await pick();
  expect(h.router.push).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener);
});
