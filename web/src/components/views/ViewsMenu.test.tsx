import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SavedView } from "@/lib/types";
import type { SavedViews } from "./useSavedViews";
import { ViewsMenu } from "./ViewsMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const v = (id: string, name: string, scope: "personal" | "shared"): SavedView =>
  ({ id, name, scope, project_id: "p", owner_user_id: "u", filter: { v: 1 }, layout: "board", version: 1, created_at: "", updated_at: "", updated_by: null }) as SavedView;

function fake(over: Partial<SavedViews> = {}): SavedViews {
  return {
    fase2: true,
    shared: [],
    personal: [],
    personalLoading: false,
    personalError: false,
    retryPersonal: vi.fn(),
    active: null,
    modified: false,
    notice: null,
    dismissNotice: vi.fn(),
    canWriteShared: true,
    sharedFull: false,
    personalFull: false,
    pick: vi.fn(),
    draft: () => ({ filter: { v: 1, filters: { assignee_ids: [], label_ids: [], type: [], priority: [], q: "" } }, layout: "board", sort: null, dropped: 0, tooBig: false }),
    draftOf: () => ({ filter: { v: 1, filters: { assignee_ids: [], label_ids: [], type: [], priority: [], q: "" } }, layout: "board", sort: null, dropped: 0, tooBig: false }),
    create: vi.fn(),
    saveChanges: vi.fn(),
    revert: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    ...over,
  } as SavedViews;
}

async function openMenu() {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="Tampilan:"]')!;
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    await Promise.resolve();
  });
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}

test("ViewsMenu: 'Semua task' by default; empty says so; 'Simpan tampilan…' is always there", async () => {
  act(() => root.render(<ViewsMenu views={fake()} />));
  expect(host.querySelector('button[aria-label="Tampilan: Semua task"]')?.textContent).toContain("Semua task");
  const menu = await openMenu();
  expect(menu.textContent).toContain("Semua task");
  expect(menu.textContent).toContain("Belum ada tampilan tersimpan.");
  expect(menu.textContent).toContain("Simpan tampilan…");
});

test("ViewsMenu: shared and personal groups; a shared view in an archived project has no actions; picking calls pick", async () => {
  const views = fake({ shared: [v("s1", "Tim", "shared")], personal: [v("p1", "Punya saya", "personal")], canWriteShared: false });
  act(() => root.render(<ViewsMenu views={views} />));
  const menu = await openMenu();
  expect(menu.querySelector('[role="group"][aria-label="Tampilan bersama"]')?.textContent).toContain("Tim");
  expect(menu.querySelector('[role="group"][aria-label="Tampilan saya"]')?.textContent).toContain("Punya saya");
  expect(menu.textContent).not.toContain("Belum ada tampilan tersimpan.");
  expect(menu.querySelector('[aria-label="Pilihan untuk Tim"]')).toBeNull();
  expect(menu.querySelector('[aria-label="Pilihan untuk Punya saya"]')).not.toBeNull();
  const tim = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "Tim")!;
  act(() => tim.click());
  expect(views.pick).toHaveBeenCalledWith(views.shared[0]);
});

test("ViewsMenu: the view in use names the trigger, 'Diubah' shows when modified; the deleted-view notice is the page's, not the menu's", () => {
  const active = v("p1", "Punya saya", "personal");
  act(() => root.render(<ViewsMenu views={fake({ personal: [active], active, modified: true })} />));
  expect(host.querySelector('button[aria-label="Tampilan: Punya saya"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="Tampilan Punya saya diubah"]')?.textContent).toContain("Diubah");
  expect(host.querySelector('button[aria-label="Tampilan: Punya saya"] [title="Punya saya"]')).not.toBeNull();
  act(() => root.render(<ViewsMenu views={fake({ notice: "Tampilan ini sudah dihapus." })} />));
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.querySelector('button[aria-label="Tampilan: Semua task"]')).not.toBeNull();
});

test("ViewsMenu: personal views that failed to load offer 'Coba lagi', which refetches and keeps the menu open", async () => {
  const views = fake({ personalError: true });
  act(() => root.render(<ViewsMenu views={views} />));
  const menu = await openMenu();
  expect(menu.textContent).toContain("Tampilan saya tidak bisa dimuat.");
  const retry = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "Coba lagi")!;
  act(() => retry.click());
  expect(views.retryPersonal).toHaveBeenCalled();
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
});

test("ViewsMenu (sheet): the first row reads 'Tampilan: Semua task'", () => {
  act(() => root.render(<ViewsMenu views={fake()} variant="sheet" />));
  expect(host.querySelector('button[aria-label="Tampilan: Semua task"]')?.textContent).toContain("Tampilan: Semua task");
});

test("ViewsMenu canSave={false} (Analitik): picks a view, offers no save, rename, share or delete", async () => {
  const active = v("p1", "Punya saya", "personal");
  const views = fake({ shared: [v("s1", "Tim", "shared")], personal: [active], active, modified: true });
  act(() => root.render(<ViewsMenu views={views} canSave={false} />));
  expect(host.querySelector('button[aria-label="Tampilan Punya saya diubah"]')).toBeNull();
  expect(host.textContent).toContain("diubah");
  const menu = await openMenu();
  expect(menu.textContent).not.toContain("Simpan tampilan");
  expect(menu.querySelector('[aria-label^="Pilihan untuk"]')).toBeNull();
  act(() => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "Tim")!.click());
  expect(views.pick).toHaveBeenCalledWith(views.shared[0]);
});
