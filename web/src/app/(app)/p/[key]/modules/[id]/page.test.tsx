import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Module } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The page around the panel, reduced to what this test needs: a project store whose module can disappear.
const env = vi.hoisted(() => ({ state: null as unknown, mounts: 0, progress: { data: undefined as unknown, isError: false } }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ key: "BIL", id: "m1" }),
  usePathname: () => "/p/BIL/modules/m1",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams("item=BIL-1"),
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/components/project/routeProject", () => ({ useRouteProject: () => ({ id: "p1", key: "BIL", name: "Billing" }), useRouteArchived: () => false }));
vi.mock("@/components/cycles/useCycleData", () => ({ useCycleProgress: () => env.progress, useCycleInvalidation: () => {} }));
vi.mock("@/lib/sync/useProject", () => ({ useProject: () => env.state }));
vi.mock("@/lib/lookup", () => ({ useLookupInvalidation: () => {} }));
vi.mock("@/lib/useNow", () => ({ useTodayWIB: () => "2026-12-12" }));
vi.mock("@/components/list/ListView", () => ({ ListView: () => null }));
vi.mock("@/components/modules/ModuleDialog", () => ({ ModuleDialog: () => null, DeleteModuleDialog: () => null }));
vi.mock("@/components/cycles/AddTasksDialog", () => ({ TaskPickerDialog: () => null }));
vi.mock("@/components/board/useCreateItem", () => ({ useCreateItem: () => async () => null }));
vi.mock("@/components/item/useWorkflowDialogs", () => ({ useWorkflowDialogs: () => ({ dialogs: null, interceptor: undefined }) }));
// The panel holds a draft in its own state: a remount would lose it.
vi.mock("@/components/item/ItemPanel", () => ({
  ItemPanel: ({ itemKey }: { itemKey: string }) => {
    const [draft, setDraft] = useState("");
    useEffect(() => {
      env.mounts++;
    }, []);
    return (
      <div data-test-panel>
        <span>{itemKey}</span>
        <textarea aria-label="Komentar" value={draft} onChange={(e) => setDraft(e.target.value)} />
      </div>
    );
  },
}));

import ModulePage from "./page";

const mod: Module = { id: "m1", project_id: "p1", name: "Pembayaran", description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-01T00:00:00Z" };
const stateWith = (modules: Map<string, Module>) => ({
  sync: {}, project: { id: "p1", key: "BIL" }, status: "live", fase2: true, resyncing: false,
  cycles: new Map(), items: new Map(), relations: new Map(), statuses: [], members: [], modules, labels: [],
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  env.mounts = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("a module deleted elsewhere shows the notice and keeps the open task panel mounted, its draft included (M11)", () => {
  env.state = stateWith(new Map([["m1", mod]]));
  act(() => root.render(<ModulePage />));
  expect(host.textContent).toContain("Pembayaran");
  const box = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Komentar"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Setengah jadi");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(env.mounts).toBe(1);

  env.state = stateWith(new Map());
  act(() => root.render(<ModulePage />));
  expect(host.textContent).toContain("Modul tidak ditemukan.");
  expect(env.mounts).toBe(1);
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Komentar"]')!.value).toBe("Setengah jadi");
});

test("the progress is the api's (archived tasks counted), not a count of the board tasks below", () => {
  env.state = stateWith(new Map([["m1", mod]]));
  env.progress = { isError: false, data: { cycles: [], modules: [{ module_id: "m1", total: 51, done: 34, cancelled: 1, points_total: 8, points_done: 5, points_cancelled: 0 }] } };
  act(() => root.render(<ModulePage />));
  expect(host.querySelector('[data-module-progress="Task"]')!.textContent).toBe("68% · 34 dari 50 task");
  expect(host.querySelector('[data-module-progress="Poin"]')!.textContent).toBe("5 dari 8 poin selesai");
  const bar = host.querySelector('[role="progressbar"]')!;
  expect([bar.getAttribute("aria-label"), bar.getAttribute("aria-valuenow")]).toEqual(["Progres task Pembayaran", "68"]);

  env.progress = { isError: false, data: { cycles: [], modules: [] } };
  act(() => root.render(<ModulePage />));
  expect(host.querySelector('[data-module-progress="Task"]')!.textContent).toBe("Belum ada task");
  env.progress = { isError: true, data: undefined };
  act(() => root.render(<ModulePage />));
  expect(host.textContent).toContain("Progres tidak bisa dimuat.");
});
