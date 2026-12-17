import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TaskPickerDialog } from "@/components/cycles/AddTasksDialog";
import { invalidationScope } from "@/components/cycles/useCycleData";
import { ApiError } from "@/lib/api";
import { ProjectSync, type SyncEvent } from "@/lib/sync/ProjectSync";
import type { Item, Module, Project, Snapshot } from "@/lib/types";
import { ModuleDialog } from "./ModuleDialog";
import { moduleAddTarget } from "./moduleTarget";
import { deleteModule } from "./useModuleData";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };

const mod = (id: string, name: string, over: Partial<Module> = {}): Module => ({
  id, project_id: "p1", name, description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-01T00:00:00Z", ...over,
});

function item(id: string, title: string, over: Partial<Item> = {}): Item {
  return {
    id, project_id: "p1", number: 1, key: `BIL-${id}`, type: "task", title, has_description: false, description_rev: 0, status_id: "s-todo",
    priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
    requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mocks.apiFetch.mockReset();
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;

test("Tambah task to a module: the PATCH carries the task's modules plus this one, without ids of deleted modules", async () => {
  const sync = new ProjectSync("p1", "u-me");
  const snap: Snapshot = {
    project,
    statuses: [{ id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" }],
    labels: [],
    members: [],
    // "m-gone" was deleted on the server; this copy still carries it (the strip has not arrived yet).
    items: [item("i1", "Grafik bulanan", { module_ids: ["m-other", "m-gone"] }), item("i2", "Sudah di modul", { module_ids: ["m1"] })],
    modules: [mod("m1", "Laporan"), mod("m-other", "Ekspor")],
    seq: 10,
  };
  sync.setSnapshot(snap);
  mocks.apiFetch.mockImplementation(async (_url: string, opts: { json: Partial<Item> }) => ({ ...item("i1", "Grafik bulanan"), module_ids: opts.json.module_ids, version: 2 }));
  const st = sync.getState();
  const target = moduleAddTarget(st.modules.get("m1")!, () => sync.getState());
  act(() => root.render(<TaskPickerDialog open onOpenChange={() => {}} target={target} items={st.items} statuses={st.statuses} sync={sync} onAdded={() => {}} />));

  const boxes = [...document.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
  expect(boxes).toHaveLength(1); // the task already in the module is not offered
  act(() => boxes[0].click());
  await act(async () => button("Tambahkan 1 task").click());
  expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
  expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/items/i1");
  expect(mocks.apiFetch.mock.calls[0][1].json).toEqual({ module_ids: ["m-other", "m1"] });
});

test("deleteModule: a 404 (a retried delete that already went through) counts as success; other errors do not", async () => {
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(404, "module_not_found", "Modul tidak ditemukan"));
  await expect(deleteModule("m1", "cm-1")).resolves.toBeUndefined();
  expect(mocks.apiFetch.mock.calls[0][1]).toMatchObject({ method: "DELETE", mutationId: "cm-1" });
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "project_archived", "Proyek ini diarsipkan."));
  await expect(deleteModule("m1", "cm-1")).rejects.toThrow("Proyek ini diarsipkan.");
});

test("Ubah modul: a lead who left the project shows as a disabled row and can be cleared (sent as null)", async () => {
  mocks.apiFetch.mockResolvedValue(mod("m1", "Laporan"));
  const saved = mod("m1", "Laporan", { lead_user_id: "u-left" });
  act(() => root.render(<ModuleDialog open onOpenChange={() => {}} projectId="p1" members={[{ id: "u-rd", name: "RD", handle: "rd", avatar_color: "#000", role: "member" }]} module={saved} />));
  const select = [...document.querySelectorAll("label")].find((l) => l.textContent?.startsWith("Penanggung jawab"))!;
  const lead = document.getElementById(select.htmlFor) as HTMLSelectElement;
  expect(lead.value).toBe("u-left");
  const former = [...lead.options].find((o) => o.value === "u-left")!;
  expect(former.disabled).toBe(true);
  expect(former.textContent).toBe("Penanggung jawab lama (bukan anggota lagi)");
  act(() => {
    lead.value = "";
    lead.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Simpan").click());
  expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
  expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/modules/m1");
  expect(mocks.apiFetch.mock.calls[0][1]).toMatchObject({ method: "PATCH", json: { lead_user_id: null } });
});

test("module events make only the progress stale, never a burndown", () => {
  const ev = (type: string) => ({ type }) as SyncEvent;
  expect(invalidationScope(ev("module.created"))).toBe("progress");
  expect(invalidationScope(ev("module.deleted"))).toBe("progress");
  expect(invalidationScope(ev("item.updated"))).toBe("all");
  expect(invalidationScope(ev("cycle.updated"))).toBe("all");
  expect(invalidationScope(null)).toBe("all");
  expect(invalidationScope(ev("label.created"))).toBeNull();
});
