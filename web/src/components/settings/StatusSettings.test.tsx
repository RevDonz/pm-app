import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { statusUsageKey, type StatusUsage } from "@/lib/statuses";
import type { Status, StatusCategory } from "@/lib/types";
import { DeleteStatusDialog } from "./DeleteStatusDialog";
import { StatusSettings, type StatusSync } from "./StatusSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const st = (id: string, name: string, category: StatusCategory, position: number): Status => ({ id, name, category, position, color: "#047857" });

const statuses: Status[] = [
  st("bl", "Backlog", "backlog", 0),
  st("todo", "To Do", "unstarted", 1),
  st("prog", "In Progress", "started", 2),
  st("rev", "In Review", "review", 3),
  st("aw", "Menunggu Konfirmasi", "awaiting_confirmation", 4),
  st("done", "Done", "done", 5),
  st("done2", "Rilis", "done", 6),
  st("can", "Dibatalkan", "cancelled", 7),
];
const byId = (id: string) => statuses.find((s) => s.id === id)!;
const use = (status_id: string, items: number, archived = 0): StatusUsage => ({ status_id, items, archived });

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
  vi.unstubAllGlobals();
});

const sync: StatusSync = { applyOptimistic: vi.fn(), confirm: vi.fn(), rollback: vi.fn() };

function renderSettings(props: Partial<React.ComponentProps<typeof StatusSettings>> = {}, usage?: StatusUsage[] | "pending") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (usage !== "pending") {
    const rows = usage ?? statuses.map((s) => use(s.id, s.id === "rev" ? 12 : 0, s.id === "rev" ? 3 : 0));
    qc.setQueryData(statusUsageKey("p1"), new Map(rows.map((u) => [u.status_id, u])));
  } else {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
  }
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <StatusSettings projectId="p1" statuses={statuses} ready sync={sync} mode="admin" {...props} />
      </QueryClientProvider>,
    ),
  );
}

const rowOf = (name: string) => host.querySelector<HTMLElement>(`[data-status-row="${byName(name).id}"]`)!;
const byName = (name: string) => statuses.find((s) => s.name === name)!;
const describedText = (el: Element) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent)
    .join(" ");

describe("StatusSettings", () => {
  test("category select disabled with visible help linked by aria-describedby", () => {
    renderSettings();
    const help = "Kosongkan status ini dulu untuk mengganti kategorinya.";

    const used = rowOf("In Review").querySelector("select")!;
    expect(used.disabled).toBe(true);
    expect(used.getAttribute("aria-label")).toBe("Kategori In Review");
    expect(describedText(used)).toContain(help);
    // Visible: a plain paragraph in the row, not a tooltip or sr-only text.
    const helpEl = [...rowOf("In Review").querySelectorAll("p")].find((p) => p.textContent === help)!;
    expect(helpEl).toBeTruthy();
    expect(helpEl.className).not.toContain("sr-only");
    expect(rowOf("In Review").textContent).toContain("12 task");

    const empty = rowOf("Rilis").querySelector("select")!;
    expect(empty.disabled).toBe(false);
    expect(empty.hasAttribute("aria-describedby")).toBe(false);
    expect(rowOf("Rilis").textContent).not.toContain("Pekerjaan selesai.");
    expect(rowOf("Rilis").textContent).toContain("0 task");
    // Only the awaiting row explains its category in the row (it sends email); the rest is under "Arti kategori".
    expect(describedText(rowOf("Menunggu Konfirmasi").querySelector("select")!)).toBe("Task di sini mengirim email konfirmasi ke pemohon.");
    expect(rowOf("Menunggu Konfirmasi").textContent).toContain("Task di sini mengirim email konfirmasi ke pemohon.");
    const legend = host.querySelector("details")!;
    expect(legend.querySelector("summary")?.textContent).toBe("Arti kategori");
    expect([...legend.querySelectorAll("dt")].map((d) => d.textContent)).toEqual([
      "Backlog",
      "Belum dimulai",
      "Sedang dikerjakan",
      "Review",
      "Menunggu Konfirmasi",
      "Selesai",
      "Dibatalkan",
    ]);
    expect(legend.querySelectorAll("dd")[5].textContent).toBe("Pekerjaan selesai.");
  });

  test("rows in board order with a drag handle, ↑/↓ buttons, inline name and ⋯ menu", () => {
    renderSettings({ statuses: [...statuses].reverse() });
    const rows = [...host.querySelectorAll("[data-status-row]")].map((r) => r.getAttribute("data-status-row"));
    expect(rows).toEqual(statuses.map((s) => s.id));
    const row = rowOf("In Progress");
    expect(row.querySelector('[aria-label="Urutkan In Progress"]')).toBeTruthy();
    expect(row.querySelector<HTMLButtonElement>('button[aria-label="Naikkan In Progress"]')).toBeTruthy();
    expect(row.querySelector<HTMLButtonElement>('button[aria-label="Turunkan In Progress"]')).toBeTruthy();
    expect(row.querySelector<HTMLInputElement>('input[aria-label="Nama status In Progress"]')!.value).toBe("In Progress");
    expect(row.querySelector('button[aria-label="Aksi lain untuk In Progress"]')).toBeTruthy();
    // The ends cannot move further.
    expect(rowOf("Backlog").querySelector<HTMLButtonElement>('button[aria-label="Naikkan Backlog"]')!.disabled).toBe(true);
    expect(rowOf("Dibatalkan").querySelector<HTMLButtonElement>('button[aria-label="Turunkan Dibatalkan"]')!.disabled).toBe(true);
    expect(host.textContent).toContain("Tambah status");
  });

  test("a member sees the list read-only with 'Hanya admin yang bisa mengubah status.'", () => {
    renderSettings({ mode: "member" });
    expect(host.textContent).toContain("Hanya admin yang bisa mengubah status.");
    expect(host.querySelector("input, select, button")).toBeNull();
    expect(rowOf("In Review").textContent).toContain("Review");
    expect(rowOf("In Review").textContent).toContain("12 task");
  });

  test("an archived project shows the list read-only and says why", () => {
    renderSettings({ mode: "archived" });
    expect(host.textContent).toContain("Proyek ini diarsipkan. Pulihkan proyek untuk mengubah status.");
    expect(host.querySelector("input, select, button")).toBeNull();
  });

  test("loading = 5 skeleton rows", () => {
    renderSettings({}, "pending");
    expect(host.querySelectorAll("[data-status-skeleton]")).toHaveLength(5);
    renderSettings({ ready: false });
    expect(host.querySelectorAll("[data-status-skeleton]")).toHaveLength(5);
  });

  test("a failed load says 'Status tidak bisa dimuat.' with Coba lagi", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetch);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () =>
      root.render(
        <QueryClientProvider client={qc}>
          <StatusSettings projectId="p1" statuses={statuses} ready sync={sync} mode="admin" />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(host.textContent).toContain("Status tidak bisa dimuat."));
    const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Coba lagi")!;
    expect(retry).toBeTruthy();
    await act(async () => retry.click());
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("Tambah status is off at 20 statuses and says so", () => {
    const many = Array.from({ length: 20 }, (_, i) => st(`s${i}`, `S${i}`, "started", i));
    renderSettings({ statuses: many }, many.map((s) => use(s.id, 0)));
    const add = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Tambah status"))!;
    expect(add.disabled).toBe(true);
    expect(host.textContent).toContain("Maksimal 20 status per proyek.");
  });
});

describe("StatusSettings writes", () => {
  type Call = { url: string; method: string; body: unknown };
  function stubApi(answer: (c: Call) => Response): Call[] {
    const calls: Call[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const c = { url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(c);
      return answer(c);
    });
    return calls;
  }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  test("a rename is optimistic, and the api's refusal rolls it back with the error in the row", async () => {
    const calls = stubApi(() => json(409, { error: { code: "status_name_taken", message: "Nama status sudah dipakai di proyek ini." } }));
    const s = { applyOptimistic: vi.fn(), confirm: vi.fn(), rollback: vi.fn() };
    renderSettings({ sync: s });
    const input = rowOf("Rilis").querySelector<HTMLInputElement>("input")!;
    act(() => input.focus());
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "  Done  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.blur());
    await vi.waitFor(() => expect(s.rollback).toHaveBeenCalled());
    expect(calls[0]).toMatchObject({ url: "/api/statuses/done2", method: "PATCH", body: { name: "Done" } });
    const cmid = s.applyOptimistic.mock.calls[0][0];
    expect(s.rollback).toHaveBeenCalledWith(cmid);
    expect(s.confirm).not.toHaveBeenCalled();
    // The optimistic patch renames only that status.
    const patched = s.applyOptimistic.mock.calls[0][1]({ statuses } as never) as { statuses: Status[] };
    expect(patched.statuses.find((x) => x.id === "done2")?.name).toBe("Done");
    expect(patched.statuses.find((x) => x.id === "done")?.name).toBe("Done");
    expect(rowOf("Rilis").querySelector('[role="alert"]')?.textContent).toBe("Nama status sudah dipakai di proyek ini.");
    // The refused name stays in the input, so it can be corrected rather than retyped.
    expect(input.value).toBe("Done");
    // Leaving it again does not resend the same refused name; the error stays.
    act(() => input.focus());
    await act(async () => input.blur());
    expect(calls).toHaveLength(1);
    expect(rowOf("Rilis").querySelector('[role="alert"]')?.textContent).toBe("Nama status sudah dipakai di proyek ini.");

    // Esc puts the saved name back and drops the refusal with its error: the same name may be tried again.
    act(() => input.focus());
    act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(input.value).toBe("Rilis");
    expect(rowOf("Rilis").querySelector('[role="alert"]')).toBeNull();
    act(() => {
      setValue.call(input, "Done");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.blur());
    await vi.waitFor(() => expect(calls).toHaveLength(2));
  });

  test("↑ sends the whole new order and confirms on success", async () => {
    const calls = stubApi(() => json(200, { statuses }));
    const s = { applyOptimistic: vi.fn(), confirm: vi.fn(), rollback: vi.fn() };
    renderSettings({ sync: s });
    const up = rowOf("Rilis").querySelector<HTMLButtonElement>('button[aria-label="Naikkan Rilis"]')!;
    await act(async () => up.click());
    await vi.waitFor(() => expect(s.confirm).toHaveBeenCalled());
    expect(calls[0]).toMatchObject({
      url: "/api/projects/p1/statuses/order",
      method: "PUT",
      body: { status_ids: ["bl", "todo", "prog", "rev", "aw", "done2", "done", "can"] },
    });
    expect(host.querySelector("[data-status-announce]")?.textContent).toBe("Rilis sekarang di posisi 6 dari 8.");
  });
});

describe("DeleteStatusDialog", () => {
  const dialogText = () => document.body.textContent ?? "";

  test("delete dialog: 'Hapus status \"In Review\"?' and '12 task (termasuk 3 di arsip) akan dipindah ke:' with valid targets only", () => {
    act(() => root.render(<DeleteStatusDialog status={byId("rev")} statuses={statuses} usage={use("rev", 12, 3)} onDelete={vi.fn()} onClose={() => {}} />));
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Hapus status "In Review"?');
    expect(dialogText()).toContain("12 task (termasuk 3 di arsip) akan dipindah ke:");
    const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!;
    expect(select.labels?.[0]?.textContent).toBe("12 task (termasuk 3 di arsip) akan dipindah ke:");
    expect([...select.options].map((o) => o.textContent)).toEqual(["Backlog", "To Do", "In Progress"]);
    const buttons = [...document.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent);
    expect(buttons).toContain("Batal");
    expect(buttons).toContain("Hapus dan pindahkan");
  });

  test("no archive part when the archive holds none; sends the chosen target", async () => {
    const onDelete = vi.fn(async () => {});
    act(() => root.render(<DeleteStatusDialog status={byId("done")} statuses={statuses} usage={use("done", 4)} onDelete={onDelete} onClose={() => {}} />));
    expect(dialogText()).toContain("4 task akan dipindah ke:");
    expect(dialogText()).not.toContain("di arsip");
    const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Rilis"]);
    const go = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Hapus dan pindahkan")!;
    await act(async () => go.click());
    expect(onDelete).toHaveBeenCalledWith("done2");
  });

  test("the default target is a status of the same category when there is one", async () => {
    const onDelete = vi.fn(async () => {});
    const more = [...statuses, st("qa", "QA Internal", "review", 8)];
    act(() => root.render(<DeleteStatusDialog status={byId("rev")} statuses={more} usage={use("rev", 2)} onDelete={onDelete} onClose={() => {}} />));
    const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Backlog", "To Do", "In Progress", "QA Internal"]);
    expect(select.value).toBe("qa");
    const go = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Hapus dan pindahkan")!;
    await act(async () => go.click());
    expect(onDelete).toHaveBeenCalledWith("qa");
  });

  test("while the count loads it says 'Menghitung task…' and cannot delete", () => {
    act(() => root.render(<DeleteStatusDialog status={byId("rev")} statuses={statuses} usage={undefined} onDelete={vi.fn()} onClose={() => {}} />));
    expect(dialogText()).toContain("Menghitung task…");
    const go = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.startsWith("Hapus"))!;
    expect(go.disabled).toBe(true);
  });

  test("an empty status says 'Status ini kosong dan akan langsung dihapus.'", () => {
    act(() => root.render(<DeleteStatusDialog status={byId("rev")} statuses={statuses} usage={use("rev", 0)} onDelete={vi.fn()} onClose={() => {}} />));
    expect(dialogText()).toContain("Status ini kosong dan akan langsung dihapus.");
    expect(document.querySelector('[role="dialog"] select')).toBeNull();
    expect(dialogText()).not.toContain("akan dipindah ke");
  });

  test("the api's error stays in the dialog (pending confirmation)", async () => {
    const { ApiError } = await import("@/lib/api");
    const onDelete = vi.fn(async () => {
      throw new ApiError(409, "status_has_pending_confirmation", "Masih ada task yang menunggu konfirmasi pemohon di status ini.");
    });
    const two = [...statuses, st("aw2", "Cek Pemohon", "awaiting_confirmation", 8)];
    act(() => root.render(<DeleteStatusDialog status={byId("aw")} statuses={two} usage={use("aw", 1)} onDelete={onDelete} onClose={() => {}} />));
    const go = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Hapus dan pindahkan")!;
    await act(async () => go.click());
    expect(onDelete).toHaveBeenCalledWith("aw2");
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("Masih ada task yang menunggu konfirmasi pemohon di status ini.");
  });

  test("the last status of a required category cannot be deleted, said up front", () => {
    act(() => root.render(<DeleteStatusDialog status={byId("can")} statuses={statuses} usage={use("can", 2)} onDelete={vi.fn()} onClose={() => {}} />));
    expect(dialogText()).toContain("Proyek harus punya minimal satu status Dibatalkan. Tambahkan status Dibatalkan lain dulu, lalu hapus yang ini.");
    expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull(); // a rule to follow, not an error
    expect(document.querySelector('[role="dialog"] select')).toBeNull();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    expect(buttons.find((b) => b.textContent === "Hapus dan pindahkan")).toBeUndefined();
  });
});
