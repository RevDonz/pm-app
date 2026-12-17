import { withProviders } from "@/components/testProviders";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, RequesterEntry } from "@/lib/types";
import type { Stakeholder } from "@/lib/stakeholders";
import { RequesterSection, type RequesterSectionProps } from "./RequesterSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (name: string, email: string, confirmed = false, failed = false, needsLink = false): RequesterEntry => ({
  name,
  email,
  confirmed,
  ...(needsLink ? { needs_link: true } : {}),
  last_email: failed ? { outbox_id: "o1", kind: "awaiting_confirmation", status: "failed", updated_at: "2026-12-10T00:00:00Z" } : null,
});

function make(entries: RequesterEntry[], over: Partial<Item> = {}): Item {
  const first = entries[0];
  return {
    id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "task", title: "Perbaiki faktur", has_description: false, description_rev: 0, status_id: "s1",
    priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
    requester: first ? { name: first.name, email: first.email, confirmation: null, last_email: first.last_email } : null,
    requesters: entries, bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const pendingConf = (confirmed: number, total: number) => ({ id: "c1", round: 1, status: "pending", expires_at: "2099-01-01T00:00:00Z", note: null, confirmed, total });
const awaiting = (entries: RequesterEntry[]): Item => {
  const it = make(entries);
  return { ...it, requester: { ...it.requester!, confirmation: pendingConf(entries.filter((e) => e.confirmed).length, entries.length) } };
};

const stakeholders: Stakeholder[] = [
  { id: "k1", name: "Sari", email: "sari@contoh.id" },
  { id: "k2", name: "Budi", email: "budi@contoh.id" },
];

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

function draw(item: Item, props: Partial<Parameters<typeof RequesterSection>[0]> = {}, opts: { role?: "admin" | "member"; stakeholders?: Stakeholder[] } = {}) {
  const save = vi.fn<RequesterSectionProps["save"]>(async () => true);
  act(() =>
    root.render(
      withProviders(<RequesterSection item={item} sync={new ProjectSync("p1", "u-me")} save={save} clearError={() => {}} disabled={false} {...props} />, { stakeholders, ...opts }),
    ),
  );
  return save;
}
function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const input = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim() === label)!;
  return document.getElementById(l.getAttribute("for")!) as HTMLInputElement;
};
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name) as HTMLButtonElement | undefined;
const click = (name: string) => act(() => button(name)!.click());
const flush = () => act(async () => {});

test("lists every requester with a remove button", () => {
  draw(make([entry("Sari", "sari@contoh.id"), entry("Budi", "budi@contoh.id")]));
  const rows = [...host.querySelectorAll("ul[aria-label='Daftar pemohon'] > li")];
  expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("sari@contoh.id"), expect.stringContaining("budi@contoh.id")]);
  expect(button("Hapus Budi")).toBeTruthy();
});

test("closing the panel with an unsaved requester asks first: the section reports it dirty", () => {
  const onDirtyChange = vi.fn();
  draw(make([entry("Sari", "sari@contoh.id")]), { onDirtyChange });
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  click("Tambah manual");
  type(input("Nama pemohon"), "Budi");
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  type(input("Nama pemohon"), "");
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
});

test("a task without requesters opens the manual form at once; adding saves the whole list", async () => {
  const save = draw(make([]));
  type(input("Nama pemohon"), "Sari Dewi");
  type(input("Email pemohon"), "Sari@Contoh.id");
  click("Tambah pemohon");
  await flush();
  expect(save).toHaveBeenCalledWith(
    "requester",
    { requesters: [{ name: "Sari Dewi", email: "sari@contoh.id" }] },
    expect.objectContaining({ requester: expect.objectContaining({ email: "sari@contoh.id" }), requesters: [expect.objectContaining({ confirmed: false })] }),
  );
});

test("manual add keeps the existing ones in order and refuses a bad or duplicate email", async () => {
  const save = draw(make([entry("Sari", "sari@contoh.id")]));
  click("Tambah manual");
  type(input("Email pemohon"), "bukan-email");
  click("Tambah pemohon");
  expect(host.textContent).toContain("Format email pemohon tidak valid");
  type(input("Email pemohon"), "SARI@contoh.id");
  click("Tambah pemohon");
  await flush();
  expect(host.textContent).toContain("Email pemohon tidak boleh sama.");
  expect(save).not.toHaveBeenCalled();
  type(input("Email pemohon"), "budi@contoh.id");
  click("Tambah pemohon");
  await flush();
  expect(save.mock.calls[0][1]).toEqual({ requesters: [{ name: "Sari", email: "sari@contoh.id" }, { name: "budi", email: "budi@contoh.id" }] });
});

test("picking from the stakeholder list adds one; those already added are shown as taken", async () => {
  const save = draw(make([entry("Sari", "sari@contoh.id")]));
  const box = document.querySelector("input[role=combobox]") as HTMLInputElement;
  act(() => box.click());
  const options = [...document.querySelectorAll("[role=option]")] as HTMLElement[];
  expect(options).toHaveLength(2);
  expect(options[0].getAttribute("aria-disabled")).toBe("true");
  act(() => options[0].click());
  expect(save).not.toHaveBeenCalled();
  act(() => options[1].click());
  await flush();
  expect(save.mock.calls[0][1]).toEqual({ requesters: [{ name: "Sari", email: "sari@contoh.id" }, { name: "Budi", email: "budi@contoh.id" }] });
});

test("removing one saves the list without it", async () => {
  const save = draw(make([entry("Sari", "sari@contoh.id"), entry("Budi", "budi@contoh.id")]));
  click("Hapus Sari");
  await flush();
  expect(save.mock.calls[0][1]).toEqual({ requesters: [{ name: "Budi", email: "budi@contoh.id" }] });
  expect(save.mock.calls[0][2]).toMatchObject({ requester: { email: "budi@contoh.id" } });
});

test("with 10 requesters adding is closed and says why", () => {
  const ten = Array.from({ length: 10 }, (_, i) => entry(`P${i}`, `p${i}@contoh.id`));
  draw(make(ten));
  expect(host.textContent).toContain("Maksimal 10 pemohon.");
  expect(button("Tambah manual")).toBeUndefined();
  expect(document.querySelector("input[role=combobox]")).toBeNull();
});

test("during a round: status per row, progress and who is awaited", () => {
  draw(awaiting([entry("Sari", "sari@contoh.id", true), entry("Budi", "budi@contoh.id"), entry("Ani", "ani@contoh.id")]));
  const text = host.textContent ?? "";
  expect(text).toContain("1 dari 3 pemohon sudah mengonfirmasi");
  expect(text).toContain("Menunggu: Budi, Ani");
  expect(text).toContain("Sudah konfirmasi");
});

test("no progress line for a single requester", () => {
  draw(awaiting([entry("Sari", "sari@contoh.id")]));
  expect(host.textContent).not.toContain("pemohon sudah mengonfirmasi");
});

test("the last requester cannot be removed while the task awaits confirmation", async () => {
  const save = draw(awaiting([entry("Sari", "sari@contoh.id")]));
  click("Hapus Sari");
  await flush();
  expect(save).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Task ini perlu email pemohon. Isi email pemohon dulu.");
});

test("the last requester may go when the task is not awaiting", async () => {
  const save = draw(make([entry("Sari", "sari@contoh.id")]));
  click("Hapus Sari");
  await flush();
  expect(save.mock.calls[0][1]).toEqual({ requesters: [] });
});

test("a failed email shows on its row with one resend button; a server error shows inline", () => {
  draw(make([entry("Sari", "sari@contoh.id"), entry("Budi", "budi@contoh.id", false, true)]), { error: "Maksimal 10 pemohon." });
  expect(host.textContent).toContain("Email gagal terkirim");
  expect(button("Kirim ulang")).toBeTruthy();
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Maksimal 10 pemohon.");
});

test("in a pending round a requester with no email yet shows no link and the resend", () => {
  draw(awaiting([entry("Sari", "sari@contoh.id", true), entry("Budi", "budi@contoh.id", false, false, true)]));
  expect(host.textContent).toContain("Belum ada tautan");
  expect(host.textContent).toContain("batas harian");
  expect(button("Kirim ulang")).toBeTruthy();
});

test("without needs_link from the api nothing is guessed from last_email", () => {
  draw(awaiting([entry("Sari", "sari@contoh.id", true), entry("Budi", "budi@contoh.id")]));
  expect(host.textContent).not.toContain("Belum ada tautan");
  expect(host.textContent).not.toContain("Kirim ulang");
});

test("a name-only requester shows as a row without email", () => {
  draw(make([], { requester: { name: "Pak Dedi", email: "", confirmation: null, last_email: null } }));
  expect(host.textContent).toContain("Pak Dedi");
  expect(host.textContent).toContain("Tanpa email");
});

test("an admin can keep a typed requester in the stakeholder list", async () => {
  const save = draw(make([]), {}, { role: "admin" });
  type(input("Email pemohon"), "baru@contoh.id");
  expect(host.textContent).toContain("Simpan ke daftar stakeholder");
  save.mockClear();
  // a member does not get the offer
  draw(make([]), {}, { role: "member" });
  type(input("Email pemohon"), "baru@contoh.id");
  expect(host.textContent).not.toContain("Simpan ke daftar stakeholder");
});

test("read-only: names as text, no editing", () => {
  draw(make([entry("Sari", "sari@contoh.id"), entry("Budi", "budi@contoh.id")]), { readOnly: true });
  expect(host.textContent).toContain("budi@contoh.id");
  expect(button("Hapus Budi")).toBeUndefined();
  expect(button("Tambah manual")).toBeUndefined();
});

test("an intake request keeps one requester: no adding next to the first", () => {
  draw(make([entry("Sari", "sari@contoh.id")], { intake_state: "pending" }));
  expect(host.textContent).toContain("Permintaan masuk hanya punya satu pemohon.");
  expect(button("Tambah manual")).toBeUndefined();
  expect(button("Hapus Sari")).toBeTruthy();
});
