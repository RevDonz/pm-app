import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ShareSubPage } from "@/lib/pageShare";
import type { PageMeta } from "@/lib/types";
import { ShareDialog, type ShareDialogProps } from "./ShareDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page: PageMeta = {
  id: "a", project_id: "p1", parent_id: null, title: "Panduan", sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u-me", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null,
};
const URL_A = `http://localhost:8780/s/${"a".repeat(43)}`;
const URL_B = `http://localhost:8780/s/${"b".repeat(43)}`;

let host: HTMLDivElement;
let root: Root;
let calls: string[];
let state: { is_public: boolean; url: string | null };
let links: string[];
let refuse: { status: number; message: string } | null;
const copied: string[] = [];
let subs: ShareSubPage[];
let bodies: unknown[];
/** A sub-page that appears between the list and the switch. */
let late: ShareSubPage | null;
const sub = (id: string, title: string, by = "u-me", name = "Saya"): ShareSubPage => ({ id, title, created_by: by, created_by_name: name });

beforeEach(() => {
  calls = [];
  links = [URL_A, URL_B];
  state = { is_public: false, url: null };
  refuse = null;
  copied.length = 0;
  subs = [];
  bodies = [];
  late = null;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (refuse && method !== "GET") return Promise.resolve(new Response(JSON.stringify({ error: { code: "x", message: refuse.message } }), { status: refuse.status }));
    if (method === "POST") {
      const confirmed: string[] = init.body ? JSON.parse(String(init.body)).confirmed_subpage_ids : [];
      bodies.push(confirmed);
      if (late) {
        subs = [...subs, late];
        late = null;
      }
      if (subs.some((s) => !confirmed.includes(s.id))) {
        return Promise.resolve(new Response(JSON.stringify({ error: { code: "subpages_changed", message: "Sub-halaman yang ikut dibagikan perlu dikonfirmasi dulu." }, subpages: subs }), { status: 409 }));
      }
      state = { is_public: true, url: links.shift()! };
    }
    if (method === "DELETE") state = { is_public: false, url: null };
    return Promise.resolve(new Response(JSON.stringify({ ...state, subpages: subs }), { status: 200 }));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 10)));
};
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const toggle = () => dialog().querySelector<HTMLInputElement>('input[role="switch"]')!;
const link = () => dialog().querySelector<HTMLInputElement>("input[readonly]");
const button = (name: string) => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);
async function show(over: Partial<ShareDialogProps> = {}) {
  const props = { page, parent: undefined, meId: "u-me", subPages: 2, canManage: true, archived: false, onClose: vi.fn(), returnFocus: vi.fn(), ...over };
  act(() => root.render(<ShareDialog {...props} />));
  await settle();
  return props;
}

test("off by default, with the warning before it is switched on; on shows the link; off again takes it away", async () => {
  await show();
  expect(calls).toEqual(["GET /api/pages/a/share"]);
  expect(toggle().checked).toBe(false);
  expect(link()).toBeNull();
  expect(dialog().textContent).toContain("Siapa pun yang punya tautan ini bisa membacanya tanpa masuk, termasuk 2 sub-halaman.");

  await act(async () => toggle().click());
  await settle();
  expect(calls.slice(-2)).toEqual(["GET /api/pages/a/share", "POST /api/pages/a/share"]); // no sub-pages: no question
  expect(dialog().textContent).not.toContain("juga akan bisa dibaca publik");
  expect(toggle().checked).toBe(true);
  expect(link()!.value).toBe(URL_A);
  await act(async () => button("Salin tautan")!.click());
  await settle();
  expect(copied).toEqual([URL_A]);
  expect(dialog().textContent).toContain("Tautan disalin.");

  await act(async () => toggle().click());
  await settle();
  expect(calls.at(-1)).toBe("DELETE /api/pages/a/share");
  expect(toggle().checked).toBe(false);
  expect(link()).toBeNull();
});

test("a member who may not switch it sees the link and why", async () => {
  state = { is_public: true, url: URL_A };
  await show({ canManage: false });
  expect(toggle().disabled).toBe(true);
  expect(link()!.value).toBe(URL_A);
  expect(dialog().textContent).toContain("Hanya pembuat halaman atau admin yang bisa mengubahnya.");
});

test("an archived project cannot switch on, but can switch off", async () => {
  await show({ archived: true });
  expect(toggle().disabled).toBe(true);
  expect(dialog().textContent).toContain("Proyek ini diarsipkan: tautan publik tidak bisa dibuka selama diarsipkan.");
  state = { is_public: true, url: URL_A };
  await show({ archived: true, page: { ...page, version: 2 } });
  expect(toggle().disabled).toBe(false);
});

test("a sub-page of a public page says it is public through it", async () => {
  await show({ page: { ...page, parent_id: "p" }, parent: { ...page, id: "p", title: "Induk", is_public: true }, subPages: 0 });
  expect(dialog().textContent).toContain('Halaman ini sudah publik lewat halaman induk "Induk".');
});

test("a refusal is shown and the switch stays as it was", async () => {
  await show();
  refuse = { status: 403, message: "Hanya pembuat halaman atau admin yang bisa membagikannya." };
  await act(async () => toggle().click());
  await settle();
  expect(toggle().checked).toBe(false);
  expect(dialog().querySelector("[role=alert]")!.textContent).toContain("Hanya pembuat halaman atau admin yang bisa membagikannya.");
});

const listed = () => [...dialog().querySelectorAll("li")].map((li) => li.textContent);

test("a page with sub-pages lists them first, marking those somebody else made; Batal shares nothing", async () => {
  subs = [sub("s1", "Lampiran"), sub("s2", "", "u2", "Budi")];
  await show();
  await act(async () => toggle().click());
  await settle();
  expect(dialog().textContent).toContain("2 sub-halaman ini juga akan bisa dibaca publik");
  expect(listed()).toEqual(["Lampiran", "Tanpa judul · dibuat oleh Budi"]);
  expect(document.activeElement).toBe(button("Batal"));
  // The list scrolls: a keyboard must be able to get into it.
  const list = dialog().querySelector("ul")!;
  expect([list.tabIndex, list.getAttribute("aria-label")]).toEqual([0, "Sub-halaman yang ikut dibagikan"]);
  await act(async () => button("Batal")!.click());
  await settle();
  expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  expect(toggle().checked).toBe(false);
  expect(document.activeElement).toBe(toggle());

  await act(async () => toggle().click());
  await settle();
  await act(async () => button("Bagikan")!.click());
  await settle();
  expect(bodies).toEqual([["s1", "s2"]]);
  expect(toggle().checked).toBe(true);
  expect(link()!.value).toBe(URL_A);
  expect(document.activeElement).toBe(toggle()); // after the switch was busy, too
});

test("a sub-page added after the list was shown: the new list is asked again", async () => {
  subs = [sub("s1", "Lampiran")];
  late = sub("s9", "Menyusul", "u2", "Budi");
  await show();
  await act(async () => toggle().click());
  await settle();
  await act(async () => button("Bagikan")!.click());
  await settle();
  expect(listed()).toEqual(["Lampiran", "Menyusul · dibuat oleh Budi"]);
  expect(dialog().textContent).toContain("Daftar sub-halaman berubah. Periksa lagi.");
  await act(async () => button("Bagikan")!.click());
  await settle();
  expect(bodies).toEqual([["s1"], ["s1", "s9"]]);
  expect(toggle().checked).toBe(true);
});

test("the sharing state cannot be read: said, with a retry that brings the switch", async () => {
  const good = fetch;
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ error: { code: "internal", message: "Server sedang bermasalah." } }), { status: 500 })));
  await show();
  expect(dialog().querySelector("[role=alert]")!.textContent).toContain("Server sedang bermasalah.");
  expect(dialog().querySelector('input[role="switch"]')).toBeNull();
  vi.stubGlobal("fetch", good);
  await act(async () => button("Coba lagi")!.click());
  await settle();
  expect(calls).toEqual(["GET /api/pages/a/share"]);
  expect(toggle().checked).toBe(false);
  expect(dialog().querySelector("[role=alert]")).toBeNull();
  expect(button("Coba lagi")).toBeUndefined();
  expect(document.activeElement).toBe(toggle()); // the button is gone: the focus is not lost with it
});

const failing = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "internal", message: "Server sedang bermasalah." } }), { status: 500 }));

test("a retry that fails too leaves the focus on the message, and a later read does not pull it away", async () => {
  const good = fetch;
  vi.stubGlobal("fetch", failing);
  const props = await show();
  await act(async () => button("Coba lagi")!.click());
  await settle();
  expect(document.activeElement!.getAttribute("role")).toBe("alert"); // FormError takes it: Coba lagi is next
  vi.stubGlobal("fetch", good);
  dialog().querySelector<HTMLButtonElement>('button[aria-label="Tutup"]')!.focus();
  await show({ ...props, page: { ...page, version: 2 } });
  expect(document.activeElement!.getAttribute("aria-label")).toBe("Tutup");
  expect(dialog().querySelector("[role=alert]")).toBeNull();
});

test("a switch that answers takes away the message of a failed read", async () => {
  const good = fetch;
  await show();
  vi.stubGlobal("fetch", failing);
  await show({ page: { ...page, version: 2 } });
  expect(button("Coba lagi")).toBeDefined();
  vi.stubGlobal("fetch", good);
  await act(async () => toggle().click());
  await settle();
  expect(toggle().checked).toBe(true);
  expect(dialog().querySelector("[role=alert]")).toBeNull();
  expect(button("Coba lagi")).toBeUndefined();
});
