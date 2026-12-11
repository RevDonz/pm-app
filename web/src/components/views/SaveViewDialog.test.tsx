import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { SaveViewDialog, type SaveViewDialogProps } from "./SaveViewDialog";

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

function render(over: Partial<SaveViewDialogProps> = {}) {
  const props: SaveViewDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    mode: "create",
    canShare: true,
    sharedFull: false,
    personalFull: false,
    onSubmit: vi.fn(async () => {}),
    ...over,
  };
  act(() => root.render(<SaveViewDialog {...props} />));
  return props;
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const nameInput = () => dialog().querySelector<HTMLInputElement>("input:not([role=switch])")!;
const sw = () => dialog().querySelector<HTMLInputElement>('input[role="switch"]')!;
const saveButton = () => [...dialog().querySelectorAll("button")].find((b) => b.getAttribute("type") === "submit")!;
function type(v: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput(), v);
    nameInput().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => {
    saveButton().click();
    await Promise.resolve();
  });
}

test("SaveViewDialog: Nama, the shared switch off by default, Simpan sends the trimmed name and the scope", async () => {
  const props = render();
  expect(dialog().textContent).toContain("Simpan tampilan");
  expect(dialog().textContent).toContain("Bagikan ke semua anggota proyek");
  expect(sw().checked).toBe(false);
  type("  Bug saya  ");
  act(() => sw().click());
  await submit();
  expect(props.onSubmit).toHaveBeenCalledWith("Bug saya", true);
  expect(props.onOpenChange).toHaveBeenCalledWith(false);
});

test("SaveViewDialog: a blank or too long name is refused before any request", async () => {
  const props = render();
  type("   ");
  await submit();
  expect(dialog().textContent).toContain("Isi nama tampilan.");
  type("x".repeat(61));
  await submit();
  expect(dialog().textContent).toContain("Nama tampilan maksimal 60 karakter.");
  expect(props.onSubmit).not.toHaveBeenCalled();
});

test("SaveViewDialog: the api's message is shown (name taken, too many, archived project)", async () => {
  render({ onSubmit: vi.fn(async () => Promise.reject(new ApiError(409, "view_name_taken", "Nama tampilan sudah dipakai."))) });
  type("Bug saya");
  await submit();
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Nama tampilan sudah dipakai.");
});

test("SaveViewDialog: in an archived project only a personal view can be saved; at 50 views the scope is full", () => {
  render({ canShare: false, personalFull: true, dropped: 2 });
  expect(sw().disabled).toBe(true);
  expect(dialog().textContent).toContain("Proyek ini diarsipkan: hanya tampilan pribadi yang bisa disimpan.");
  expect(dialog().textContent).toContain("Tampilan saya sudah 50 (batas maksimal). Hapus salah satu dulu, atau bagikan ke tim.");
  expect(dialog().textContent).toContain("2 pilihan filter tidak ikut disimpan karena sudah dihapus dari proyek ini.");
  expect(saveButton().disabled).toBe(true);
  // The limit is a note, not an alert: it does not take the focus from Nama.
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(document.activeElement).toBe(nameInput());
});

test("SaveViewDialog: a filter over 8 KB is a note (no alert, focus stays on Nama) and Simpan is off", () => {
  render({ tooBig: true });
  expect(dialog().textContent).toContain("Filter terlalu besar untuk disimpan. Kurangi pilihannya dulu.");
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(document.activeElement).toBe(nameInput());
  expect(saveButton().disabled).toBe(true);
});

test("SaveViewDialog: shared scope full says so for the shared views", () => {
  render({ sharedFull: true });
  act(() => sw().click());
  expect(dialog().textContent).toContain("Tampilan bersama sudah 50 (batas maksimal). Hapus salah satu dulu.");
  expect(saveButton().disabled).toBe(true);
});

test("SaveViewDialog (Bagikan ke tim): the copy is explained and the button reads 'Bagikan'", async () => {
  const props = render({ mode: "share", initialName: "Bug saya", initialError: "Nama tampilan sudah dipakai." });
  expect(dialog().textContent).toContain("Bagikan ke tim");
  expect(dialog().textContent).toContain("Salinan bersama akan dibuat; tampilan pribadi Anda tetap ada. Semua anggota bisa memakai dan mengubahnya.");
  expect(saveButton().textContent).toBe("Bagikan");
  expect(sw()).toBeNull();
  type("Bug tim");
  await submit();
  expect(props.onSubmit).toHaveBeenCalledWith("Bug tim", true);
});
