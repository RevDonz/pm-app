import { withProviders } from "@/components/testProviders";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project, Status } from "@/lib/types";
import { AwaitingDialog } from "./AwaitingDialog";
import { CancelDialog } from "./CancelDialog";
import { CloseWithoutConfirmationDialog } from "./CloseWithoutConfirmationDialog";
import { useMoveItem } from "@/components/board/useMoveItem";
import { useWorkflowDialogs } from "./useWorkflowDialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const status: Status = { id: "s-await", name: "Menunggu Konfirmasi", category: "awaiting_confirmation", position: 4, color: "" };
const base: Item = {
  id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "task", title: "Perbaiki faktur", has_description: false, description_rev: 0, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
  requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
};
const withRequester: Item = { ...base, requester: { name: "Sari", email: "sari@contoh.id", confirmation: null, last_email: null } };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mocks.apiFetch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function syncWith(item: Item) {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: [status], labels: [], members: [], items: [item], seq: 1 });
  return sync;
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);
const field = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim() === label);
  return document.getElementById(l?.getAttribute("for") ?? "") as HTMLInputElement | HTMLTextAreaElement | null;
};
function type(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error("no such field");
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (b: HTMLElement | undefined) => act(() => b!.click());
const text = () => document.body.textContent ?? "";

describe("AwaitingDialog", () => {
  function mount(item: Item) {
    const onResolve = vi.fn();
    const onCloseWithout = vi.fn();
    act(() => root.render(withProviders(<AwaitingDialog item={item} sync={syncWith(item)} onResolve={onResolve} onCloseWithout={onCloseWithout} />)));
    return { onResolve, onCloseWithout };
  }

  test("has the title, the exact email subject and the recipient in a preview", () => {
    mount(withRequester);
    expect(text()).toContain("Kirim konfirmasi ke pemohon");
    expect(text()).toContain("[BIL-7] Mohon konfirmasi: Perbaiki faktur");
    expect(text()).toContain("sari@contoh.id");
    expect(field("Email pemohon")).toBeNull(); // known requester: nothing to ask
  });

  test("with several requesters it says how many get an email and lists them", () => {
    const three = { ...withRequester, requesters: ["sari", "budi", "ani"].map((n) => ({ name: n, email: `${n}@contoh.id`, confirmed: false, last_email: null })) };
    mount(three);
    expect(text()).toContain("Email konfirmasi dikirim ke 3 pemohon");
    expect(text()).toContain("budi@contoh.id");
    expect(text()).toContain("ani@contoh.id");
  });

  test("AwaitingDialog without a known or typed email shows 'Tanpa email — pemohon tidak menerima email konfirmasi.' instead of the preview", () => {
    mount(base);
    const note = "Tanpa email — pemohon tidak menerima email konfirmasi.";
    expect(text()).toContain(note);
    expect(text()).not.toContain("Pratinjau email");
    type(field("Email pemohon"), "sari@contoh.id");
    expect(text()).not.toContain(note);
    expect(text()).toContain("Pratinjau email");
  });

  test("with a known requester, Kirim resolves with the note only", async () => {
    const { onResolve } = mount(withRequester);
    type(field("Catatan untuk pemohon"), "  Sudah diperbaiki  ");
    expect(text()).toContain("Sudah diperbaiki"); // note shown in the preview
    await act(async () => click(button("Kirim")));
    expect(onResolve).toHaveBeenCalledWith({ completion_note: "Sudah diperbaiki" });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  test("without a note nothing is sent for it", async () => {
    const { onResolve } = mount(withRequester);
    await act(async () => click(button("Kirim")));
    expect(onResolve).toHaveBeenCalledWith({});
  });

  test("without a requester email, a blank or malformed address blocks Kirim", async () => {
    const { onResolve } = mount(base);
    await act(async () => click(button("Kirim")));
    expect(text()).toContain("Email pemohon wajib diisi");
    type(field("Email pemohon"), "bukan-email");
    await act(async () => click(button("Kirim")));
    expect(text()).toContain("Format email pemohon tidak valid");
    expect(onResolve).not.toHaveBeenCalled();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  test("a valid address is saved on the item first, then the move goes ahead", async () => {
    const { onResolve } = mount(base);
    mocks.apiFetch.mockResolvedValue({ ...withRequester, version: 2 });
    type(field("Nama pemohon"), "Sari");
    type(field("Email pemohon"), " Sari@Contoh.ID ");
    type(field("Catatan untuk pemohon"), "Silakan dicek");
    await act(async () => click(button("Kirim")));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/items/i1");
    expect(mocks.apiFetch.mock.calls[0][1]).toMatchObject({ method: "PATCH", json: { requesters: [{ name: "Sari", email: "sari@contoh.id" }] } });
    expect(onResolve).toHaveBeenCalledWith({ completion_note: "Silakan dicek" });
  });

  test("when the server refuses the requester, the message shows and the move is not resolved", async () => {
    const { onResolve } = mount(base);
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "invalid_requester_email", "Format email pemohon tidak valid"));
    type(field("Email pemohon"), "a@b.co");
    await act(async () => click(button("Kirim")));
    expect(text()).toContain("Format email pemohon tidak valid");
    expect(onResolve).not.toHaveBeenCalled();
  });

  test("the note is capped at 2000 characters, with a counter", async () => {
    const { onResolve } = mount(withRequester);
    type(field("Catatan untuk pemohon"), "a".repeat(2001));
    expect(text()).toContain("2001/2000");
    await act(async () => click(button("Kirim")));
    expect(text()).toContain("Catatan maksimal 2000 karakter");
    expect(onResolve).not.toHaveBeenCalled();
    type(field("Catatan untuk pemohon"), "a".repeat(2000));
    expect(text()).toContain("2000/2000");
    await act(async () => click(button("Kirim")));
    expect(onResolve).toHaveBeenCalled();
  });

  test("Tutup tanpa konfirmasi… hands over to the close dialog", () => {
    const { onCloseWithout, onResolve } = mount(withRequester);
    click(button("Tutup tanpa konfirmasi…"));
    expect(onCloseWithout).toHaveBeenCalled();
    expect(onResolve).not.toHaveBeenCalled();
  });

  test("Batal and Esc cancel the move", () => {
    const { onResolve } = mount(withRequester);
    click(button("Batal"));
    expect(onResolve).toHaveBeenLastCalledWith(null);
    act(() => {
      $("[role=dialog]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onResolve).toHaveBeenCalledTimes(2);
    expect(onResolve).toHaveBeenLastCalledWith(null);
  });
});

describe("CloseWithoutConfirmationDialog", () => {
  function mount() {
    const onResolve = vi.fn();
    act(() => root.render(<CloseWithoutConfirmationDialog item={withRequester} onResolve={onResolve} />));
    return onResolve;
  }

  test("the reason is required (blank and whitespace do not pass)", () => {
    const onResolve = mount();
    click(button("Tutup tanpa konfirmasi"));
    expect(text()).toContain("Isi alasan menutup tanpa konfirmasi");
    type(field("Alasan"), "    ");
    click(button("Tutup tanpa konfirmasi"));
    expect(onResolve).not.toHaveBeenCalled();
  });

  test("a reason is trimmed and returned; more than 1000 characters is refused", () => {
    const onResolve = mount();
    type(field("Alasan"), "x".repeat(1001));
    click(button("Tutup tanpa konfirmasi"));
    expect(text()).toContain("Alasan maksimal 1000 karakter");
    expect(onResolve).not.toHaveBeenCalled();
    type(field("Alasan"), "  Pemohon sudah konfirmasi lewat telepon ");
    click(button("Tutup tanpa konfirmasi"));
    expect(onResolve).toHaveBeenCalledWith({ close_without_confirmation_reason: "Pemohon sudah konfirmasi lewat telepon" });
  });

  test("Batal cancels", () => {
    const onResolve = mount();
    click(button("Batal"));
    expect(onResolve).toHaveBeenCalledWith(null);
  });
});

describe("CancelDialog", () => {
  test("Beri tahu pemohon is checked by default and its value is returned", () => {
    const onResolve = vi.fn();
    act(() => root.render(<CancelDialog item={withRequester} onResolve={onResolve} />));
    const box = field("Beri tahu pemohon") as HTMLInputElement;
    expect(box.checked).toBe(true);
    click(button("Batalkan task"));
    expect(onResolve).toHaveBeenLastCalledWith({ notify_requester: true });
    click(box);
    click(button("Batalkan task"));
    expect(onResolve).toHaveBeenLastCalledWith({ notify_requester: false });
  });

  test("with several requesters it speaks of all of them", () => {
    const two = { ...withRequester, requesters: ["sari", "budi"].map((n) => ({ name: n, email: `${n}@contoh.id`, confirmed: false, last_email: null })) };
    act(() => root.render(<CancelDialog item={two} onResolve={vi.fn()} />));
    expect(field("Beri tahu semua pemohon")).not.toBeNull();
    expect(text()).toContain("punya 2 pemohon");
  });

  test("Kembali cancels the move", () => {
    const onResolve = vi.fn();
    act(() => root.render(<CancelDialog item={withRequester} onResolve={onResolve} />));
    click(button("Kembali"));
    expect(onResolve).toHaveBeenCalledWith(null);
  });
});

describe("the awaiting dialog around a failed move", () => {
  function mountFlow(item: Item) {
    const sync = syncWith(item);
    let move!: ReturnType<typeof useMoveItem>["move"];
    function Flow() {
      const { interceptor, dialogs } = useWorkflowDialogs(sync, [status]);
      move = useMoveItem(project, sync, interceptor).move;
      return <>{dialogs}</>;
    }
    act(() => root.render(withProviders(<Flow />)));
    return { sync, start: () => act(() => void move(item.id, status.id, null)) };
  }

  test("awaiting dialog stays open with its note and the error when the move fails", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(422, "workflow_invalid", "Gagal memindahkan task dari server"));
    const { start } = mountFlow(withRequester);
    await start();
    type(field("Catatan untuk pemohon"), "Sudah beres");
    await act(async () => click(button("Kirim")));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Kirim konfirmasi ke pemohon");
    expect(field("Catatan untuk pemohon")!.value).toBe("Sudah beres");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Gagal memindahkan task dari server");
    expect(button("Kirim")!.disabled).toBe(false);
  });

  test("submitting again after a failed move resends it with the note", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "Gagal"));
    const { start } = mountFlow(withRequester);
    await start();
    type(field("Catatan untuk pemohon"), "Sudah beres");
    await act(async () => click(button("Kirim")));
    mocks.apiFetch.mockResolvedValueOnce({ ...withRequester, status_id: status.id, version: 2 });
    await act(async () => click(button("Kirim")));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    expect(mocks.apiFetch.mock.calls[1][1].json).toMatchObject({ status_id: status.id, completion_note: "Sudah beres" });
    expect(text()).not.toContain("Kirim konfirmasi ke pemohon"); // success closes it
  });

  async function failedOnce() {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "Gagal"));
    const flow = mountFlow(withRequester);
    await flow.start();
    await act(async () => click(button("Kirim")));
    return flow;
  }

  test("a retry during a resync leaves busy with an error and the dialog can be closed", async () => {
    const { sync } = await failedOnce();
    act(() => sync.beginResync());
    await act(async () => click(button("Kirim")));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Papan sedang disinkronkan");
    expect(button("Kirim")!.disabled).toBe(false);
    await act(async () => click(button("Batal")));
    expect(text()).not.toContain("Kirim konfirmasi ke pemohon");
  });

  test("a retry after the item was deleted leaves busy with an error and the dialog can be closed", async () => {
    const { sync } = await failedOnce();
    act(() => sync.setSnapshot({ project, statuses: [status], labels: [], members: [], items: [], seq: 2 }));
    await act(async () => click(button("Kirim")));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(button("Kirim")!.disabled).toBe(false);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => click(button("Batal")));
    expect(text()).not.toContain("Kirim konfirmasi ke pemohon");
  });

  test("Tutup tanpa konfirmasi after a failed move sends the move with the reason", async () => {
    await failedOnce();
    click(button("Tutup tanpa konfirmasi…"));
    type(field("Alasan"), "Sudah dibahas lewat telepon");
    mocks.apiFetch.mockResolvedValueOnce({ ...withRequester, status_id: status.id, version: 2 });
    await act(async () => click(button("Tutup tanpa konfirmasi")));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    expect(mocks.apiFetch.mock.calls[1][1].json).toHaveProperty("close_without_confirmation_reason", "Sudah dibahas lewat telepon");
  });
});
