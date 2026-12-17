import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project, Status } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" } as Project;
const status = { id: "s1", name: "To Do", category: "unstarted", position: 1, color: "" } as unknown as Status;
const item = {
  id: "i1", project_id: "p1", number: 1, key: "BIL-1", type: "task", title: "Kirim invoice", has_description: false, description_rev: 0, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
  created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
} as Item;

const store = vi.hoisted(() => ({ sync: null as unknown }));
const params = new URLSearchParams("item=BIL-1");
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({ usePathname: () => "/p/BIL", useSearchParams: () => params, useRouter: () => router }));
vi.mock("@/lib/queries", async (orig) => ({ ...(await orig<object>()), useProjects: () => ({ data: [project] }) }));
vi.mock("@/lib/user-context", () => ({ useUser: () => ({ id: "u", name: "Ani", theme: "system" }) }));
vi.mock("@/lib/sync/useProject", () => ({
  useProject: () => {
    const sync = store.sync as ProjectSync;
    return { ...sync.getState(), presence: [], sync, setOpenItem: () => {} };
  },
}));

import { Dialog } from "@/components/ui/Dialog";
import { PaletteProvider, usePalette, type PaletteApi } from "./PaletteProvider";

let host: HTMLDivElement;
let root: Root;
let api: PaletteApi;

/** The task panel's stand-in: an open Radix dialog under the palette. */
function Panel() {
  const [open, setOpen] = useState(true);
  const p = usePalette();
  useEffect(() => {
    api = p;
  }, [p]);
  return (
    <Dialog open={open} onOpenChange={setOpen} title="BIL-1" data-item-panel>
      <h2 data-panel-heading tabIndex={-1}>
        BIL-1
      </h2>
    </Dialog>
  );
}

beforeEach(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia ??= (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  localStorage.clear();
  const sync = new ProjectSync("p1", "u");
  sync.setSnapshot({ project, statuses: [status], labels: [], members: [], items: [item], seq: 1 });
  store.sync = sync;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <PaletteProvider>
          <Panel />
        </PaletteProvider>
      </QueryClientProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const press = (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
};
const panel = () => document.querySelector("[data-item-panel]");
const palette = () => document.querySelector("[data-palette]");

test("Ctrl+K then Esc in the same tick closes the palette, not the dialog under it", async () => {
  expect(panel()).not.toBeNull();
  await act(async () => {
    press("k", { ctrlKey: true });
    expect(press("Escape").defaultPrevented).toBe(true);
  });
  expect(palette()).toBeNull();
  expect(panel()).not.toBeNull();

  // With no palette open Esc is the dialog's own again.
  await act(async () => void press("Escape"));
  expect(panel()).toBeNull();
});

test("S then Esc in the same tick goes up one level: the palette stays, at the top; the next Esc closes it", async () => {
  await act(async () => {
    expect(api.run("status")).toBe(true);
    press("Escape");
  });
  expect(palette()).not.toBeNull();
  expect(palette()!.textContent).not.toContain("Ubah status ›");
  expect(panel()).not.toBeNull();

  await act(async () => void press("Escape"));
  expect(palette()).toBeNull();
  expect(panel()).not.toBeNull();
});

test("Esc goes up exactly one level once the palette is on screen; an IME's Esc is left alone", async () => {
  await act(async () => void api.run("status"));
  expect(palette()!.textContent).toContain("Ubah status ›");
  await act(async () => void press("Escape", { isComposing: true }));
  expect(palette()!.textContent).toContain("Ubah status ›");
  await act(async () => void press("Escape"));
  expect(palette()).not.toBeNull();
  expect(palette()!.textContent).not.toContain("Ubah status ›");
  expect(panel()).not.toBeNull();
});
