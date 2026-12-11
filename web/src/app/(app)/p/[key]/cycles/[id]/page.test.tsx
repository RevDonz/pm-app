import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Cycle } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The page around the panel, reduced to what this test needs: a project store whose cycle can disappear.
const env = vi.hoisted(() => ({ state: null as unknown, mounts: 0 }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ key: "BIL", id: "c1" }),
  usePathname: () => "/p/BIL/cycles/c1",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams("item=BIL-1"),
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/components/project/routeProject", () => ({ useRouteProject: () => ({ id: "p1", key: "BIL", name: "Billing" }), useRouteArchived: () => false }));
vi.mock("@/lib/sync/useProject", () => ({ useProject: () => env.state }));
vi.mock("@/lib/lookup", () => ({ useLookupInvalidation: () => {} }));
vi.mock("@/lib/useNow", () => ({ useTodayWIB: () => "2026-12-12" }));
vi.mock("@/components/cycles/useCycleData", () => ({
  useCycleInvalidation: () => {},
  useBurndown: () => ({ data: undefined, isError: false, isFetching: false, refetch: () => {} }),
}));
vi.mock("@/components/list/ListView", () => ({ ListView: () => null }));
vi.mock("@/components/cycles/CycleDialog", () => ({ CycleDialog: () => null, DeleteCycleDialog: () => null }));
vi.mock("@/components/cycles/AddTasksDialog", () => ({ AddTasksDialog: () => null }));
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

import CyclePage from "./page";

const cycle: Cycle = { id: "c1", project_id: "p1", name: "Sprint 12", goal: null, start_date: "2026-12-07", end_date: "2026-12-20", version: 1, created_at: "2026-12-01T00:00:00Z" } as Cycle;
const stateWith = (cycles: Map<string, Cycle>) => ({
  sync: {}, project: { id: "p1", key: "BIL" }, status: "live", fase2: true, resyncing: false,
  cycles, items: new Map(), relations: new Map(), statuses: [], members: [], modules: new Map(), labels: [],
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

test("a cycle deleted elsewhere shows the notice and keeps the open task panel mounted, its draft included (M11)", () => {
  env.state = stateWith(new Map([["c1", cycle]]));
  act(() => root.render(<CyclePage />));
  expect(host.textContent).toContain("Sprint 12");
  const box = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Komentar"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Setengah jadi");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(env.mounts).toBe(1);

  env.state = stateWith(new Map());
  act(() => root.render(<CyclePage />));
  expect(host.textContent).toContain("Siklus tidak ditemukan.");
  expect(env.mounts).toBe(1);
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Komentar"]')!.value).toBe("Setengah jadi");
});
