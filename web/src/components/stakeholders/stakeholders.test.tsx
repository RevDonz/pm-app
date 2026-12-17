import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Role } from "@/lib/types";
import { matchStakeholders } from "@/lib/stakeholders";
import { QuickAdd } from "@/components/board/QuickAdd";
import { AwaitingDialog } from "@/components/item/AwaitingDialog";
import { RequesterSection } from "@/components/item/RequesterSection";
import { StakeholderSettings } from "@/components/settings/StakeholderSettings";
import { withProviders } from "@/components/testProviders";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const LIST = [
  { id: "s1", name: "Budi Santoso", email: "budi@kantor.id" },
  { id: "s2", name: "Sari Dewi", email: "sari@kantor.id" },
];
const item: Item = {
  id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "task", title: "Perbaiki faktur", has_description: false, description_rev: 0, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me", requester: null, requesters: [], bug: null, version: 1,
  created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
};

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let list: typeof LIST;
beforeEach(() => {
  list = [...LIST];
  mocks.apiFetch.mockReset().mockImplementation(async (path: string, init?: { method: string }) => {
    if (path === "/api/stakeholders" && !init) return list;
    return undefined;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
async function render(ui: React.ReactNode, role: Role = "member", stakeholders = list) {
  act(() => root.render(withProviders(ui, { role, stakeholders, qc })));
  await settle();
}
function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const key = async (el: Element, k: string) => {
  act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
  await settle();
};
const click = async (el: Element) => {
  act(() => (el as HTMLElement).click());
  await settle();
};
const input = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim() === label)!;
  return document.getElementById(l.getAttribute("for")!) as HTMLInputElement;
};
const checkbox = () => [...document.querySelectorAll("label")].find((l) => l.textContent?.trim() === "Simpan ke daftar stakeholder")?.querySelector("input") ?? null;
const options = () => [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
const writes = () => mocks.apiFetch.mock.calls.filter((c) => c[1]?.method && c[1].method !== "GET").map((c) => [c[1].method, c[0], c[1].json]);

test("matching is by name or email, case ignored", () => {
  expect(matchStakeholders(LIST, "SARI").map((s) => s.id)).toEqual(["s2"]);
  expect(matchStakeholders(LIST, "kantor").map((s) => s.id)).toEqual(["s1", "s2"]);
  expect(matchStakeholders(LIST, "  ")).toEqual(LIST);
});

describe("Pemohon in the task panel", () => {
  const save = vi.fn();
  beforeEach(() => save.mockReset().mockResolvedValue(true));
  const section = (over: Partial<Item> = {}) => (
    <RequesterSection item={{ ...item, ...over }} sync={new ProjectSync("p1", "u-me")} save={save} clearError={() => {}} disabled={false} />
  );

  test("arrowing changes nothing; Enter picks and saves name and email together", async () => {
    await render(section());
    const box = input("Pilih dari stakeholder");
    await key(box, "ArrowDown");
    await key(box, "ArrowDown");
    expect(options()).toEqual(["Budi Santosobudi@kantor.id", "Sari Dewisari@kantor.id"]);
    expect(save).not.toHaveBeenCalled();
    type(box, "sari");
    await key(box, "Enter");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][1]).toEqual({ requesters: [{ name: "Sari Dewi", email: "sari@kantor.id" }] });
    expect(checkbox()).toBeNull();
  });

  test("Escape closes the list and is marked as the list's own", async () => {
    await render(section());
    const box = input("Pilih dari stakeholder");
    await key(box, "ArrowDown");
    expect(box.hasAttribute("data-esc-scope")).toBe(true);
    await key(box, "Escape");
    expect(options()).toEqual([]);
    expect(box.hasAttribute("data-esc-scope")).toBe(false);
  });

  test("no list, no picker", async () => {
    list = [];
    await render(section(), "member", []);
    expect(document.querySelector('[role="combobox"]')).toBeNull();
  });

  test("an admin who types a new requester may keep it; off until ticked", async () => {
    await render(section(), "admin");
    expect(checkbox()).toBeNull();
    type(input("Email pemohon"), "Baru@Kantor.id");
    expect(checkbox()!.checked).toBe(false);
    expect(writes()).toEqual([]);
    type(input("Nama pemohon"), "Orang Baru");
    await click(checkbox()!);
    expect(writes()).toEqual([]); // kept only once the requester is added
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Tambah pemohon")!);
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([["POST", "/api/stakeholders", { name: "Orang Baru", email: "baru@kantor.id" }]]);
    expect(host.textContent).toContain("Tersimpan di daftar stakeholder.");
  });

  test.each([
    ["a member", "member" as const, "baru@kantor.id"],
    ["an email already listed", "admin" as const, "SARI@kantor.id"],
    ["a half-typed email", "admin" as const, "baru@"],
  ])("no checkbox for %s", async (_name, role, email) => {
    await render(section(), role);
    type(input("Email pemohon"), email);
    expect(checkbox()).toBeNull();
  });

  test("no checkbox for a requester the admin did not type", async () => {
    await render(section({ requester: { name: "Lama", email: "lama@kantor.id", confirmation: null, last_email: null } }), "admin");
    expect(checkbox()).toBeNull();
  });
});

describe("Kirim konfirmasi", () => {
  const dialog = () => (
    <AwaitingDialog item={item} sync={new ProjectSync("p1", "u-me")} onResolve={() => {}} onCloseWithout={() => {}} />
  );

  test("picking fills name and email; a member has no checkbox", async () => {
    await render(dialog());
    const box = input("Pilih dari stakeholder");
    type(box, "budi");
    await key(box, "Enter");
    expect(input("Nama pemohon").value).toBe("Budi Santoso");
    expect(input("Email pemohon").value).toBe("budi@kantor.id");
    expect(writes()).toEqual([]);
    type(input("Email pemohon"), "lain@kantor.id");
    expect(checkbox()).toBeNull();
  });

  test.each([true, false])("admin, checkbox ticked=%s: the list gets the email only when ticked", async (tick) => {
    mocks.apiFetch.mockImplementation(async (path: string, init?: { method: string }) => {
      if (path === "/api/stakeholders" && !init) return list;
      return { ...item, version: 2, requester: { name: "Baru", email: "baru@kantor.id", confirmation: null, last_email: null } };
    });
    await render(dialog(), "admin");
    type(input("Email pemohon"), "baru@kantor.id");
    expect(checkbox()!.checked).toBe(false);
    if (tick) await click(checkbox()!);
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Kirim")!);
    const added = writes().filter((w) => w[1] === "/api/stakeholders");
    expect(added).toEqual(tick ? [["POST", "/api/stakeholders", { name: "baru", email: "baru@kantor.id" }]] : []);
  });
});

describe("quick add req:", () => {
  const onSubmit = vi.fn();
  beforeEach(() => onSubmit.mockReset().mockResolvedValue(null));
  const quick = () => <QuickAdd label="Tambah task" members={[]} onSubmit={onSubmit} />;
  const line = () => document.querySelector<HTMLInputElement>('[aria-label="Tambah task"]')!;

  test("offers the stakeholders and completes the email", async () => {
    await render(quick());
    type(line(), "Cetak ulang req:sar");
    await settle();
    expect(options()).toEqual(["Sari Dewisari@kantor.id"]);
    await key(line(), "Tab");
    expect(line().value).toBe("Cetak ulang req:sari@kantor.id ");
    await key(line(), "Enter");
    expect(onSubmit).toHaveBeenCalledWith("Cetak ulang req:sari@kantor.id");
    expect(writes()).toEqual([]);
  });

  test("Tab leaves a complete typed email alone, though an entry contains it", async () => {
    await render(quick(), "admin", [{ id: "s9", name: "Dian", email: "dian@kantor.id" }]);
    type(line(), "Cetak req:an@kantor.id");
    await settle();
    await key(line(), "Tab");
    expect(line().value).toBe("Cetak req:an@kantor.id");
  });

  test("an admin may keep a new email, saved after the task is made", async () => {
    await render(quick(), "admin");
    type(line(), "Cetak req:baru@kantor.id");
    await settle();
    await click(checkbox()!);
    await key(line(), "Enter");
    expect(writes()).toEqual([["POST", "/api/stakeholders", { name: "baru", email: "baru@kantor.id" }]]);
  });

  test("a failed task saves nothing; a member has no checkbox", async () => {
    onSubmit.mockResolvedValue("Gagal menambah task");
    await render(quick(), "admin");
    type(line(), "Cetak req:baru@kantor.id");
    await settle();
    await click(checkbox()!);
    await key(line(), "Enter");
    expect(writes()).toEqual([]);
    act(() => root.unmount());
    root = createRoot(host);
    await render(quick(), "member");
    type(line(), "Cetak req:baru@kantor.id");
    await settle();
    expect(checkbox()).toBeNull();
  });
});

describe("tab Stakeholder", () => {
  const byName = (name: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;

  test("adds, edits and deletes", async () => {
    await render(<StakeholderSettings />, "admin");
    type(input("Nama"), "  Orang Baru ");
    type(input("Email"), "Baru@Kantor.id");
    await click(byName("Tambah"));
    expect(writes()).toEqual([["POST", "/api/stakeholders", { name: "Orang Baru", email: "baru@kantor.id" }]]);
    mocks.apiFetch.mockClear();

    await click(byName("Ubah Sari Dewi"));
    const dialog = document.querySelector('[role="dialog"]')!;
    const name = dialog.querySelector<HTMLInputElement>("input")!;
    expect(name.value).toBe("Sari Dewi");
    type(name, "Sari D.");
    await click(byName("Simpan"));
    expect(writes()).toEqual([["PATCH", "/api/stakeholders/s2", { name: "Sari D.", email: "sari@kantor.id" }]]);
    mocks.apiFetch.mockClear();

    await click(byName("Hapus Budi Santoso"));
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Task yang sudah ada tidak berubah.");
    await click(byName("Hapus"));
    expect(writes()).toEqual([["DELETE", "/api/stakeholders/s1", undefined]]);
  });

  test("a bad email never leaves the page", async () => {
    await render(<StakeholderSettings />, "admin");
    type(input("Nama"), "A");
    type(input("Email"), "bukan");
    await click(byName("Tambah"));
    expect(host.textContent).toContain("Format email tidak valid");
    expect(writes()).toEqual([]);
  });
});
