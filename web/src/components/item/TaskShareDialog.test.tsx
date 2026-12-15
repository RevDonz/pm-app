import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Item } from "@/lib/types";
import { TaskShareDialog, type TaskShareDialogProps } from "./TaskShareDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = { id: "i7", key: "TK-7", title: "Laporan harian", version: 1 } as Item;
const URL_A = `http://localhost:8780/s/${"a".repeat(43)}`;
const NOTE = "Siapa pun yang punya tautan ini bisa membaca judul, deskripsi, lampiran, status, tenggat, dan progres subtask tanpa login. Komentar dan nama anggota tidak ikut.";

let host: HTMLDivElement;
let root: Root;
let calls: string[];
let state: { is_public: boolean; url: string | null };
let files: { id: string; item_id: string; file_name: string; size_bytes: number; has_preview: boolean }[];
let refuse: string | null;
const copied: string[] = [];

beforeEach(() => {
  calls = [];
  state = { is_public: false, url: null };
  files = [{ id: "f1", item_id: "i7", file_name: "layar.png", size_bytes: 900, has_preview: true }];
  refuse = null;
  copied.length = 0;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url}`);
    const answer = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (url === "/api/items/i7/attachments") return answer({ attachments: files });
    if (refuse && method !== "GET") return answer({ error: { code: "x", message: refuse } }, 409);
    if (method === "POST") state = { is_public: true, url: URL_A };
    if (method === "DELETE") state = { is_public: false, url: null };
    return answer(state);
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
async function show(over: Partial<TaskShareDialogProps> = {}) {
  const props = { item, canManage: true, archived: false, onClose: vi.fn(), returnFocus: vi.fn(), onChange: vi.fn(), ...over };
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TaskShareDialog {...props} />
      </QueryClientProvider>,
    ),
  );
  await settle();
  return props;
}
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};

test("off by default; the note and the files say what goes with the link", async () => {
  await show();
  expect(dialog().textContent).toContain("Bagikan task");
  expect(toggle().checked).toBe(false);
  expect(toggle().closest("label")!.textContent).toBe("Bagikan ke publik");
  expect(dialog().textContent).toContain(NOTE);
  expect(dialog().textContent).toContain("Lampiran yang ikut dibagikan");
  expect(dialog().textContent).toContain("Lampiran yang ditambahkan nanti juga ikut.");
  expect(dialog().textContent).toContain("layar.png");
  expect(link()).toBeNull();
  expect(calls).not.toContain("POST /api/items/i7/share");
});

test("on shows the link to copy, off takes it away; the panel is told", async () => {
  const props = await show();
  await click(toggle());
  expect(toggle().checked).toBe(true);
  expect(link()!.value).toBe(URL_A);
  expect(props.onChange).toHaveBeenLastCalledWith(true);
  await click(button("Salin tautan")!);
  expect(copied).toEqual([URL_A]);
  await click(toggle());
  expect(link()).toBeNull();
  expect(props.onChange).toHaveBeenLastCalledWith(false);
});

test("someone who may not switch it sees the state, the reason, and can copy the link", async () => {
  state = { is_public: true, url: URL_A };
  await show({ canManage: false });
  expect(toggle().checked).toBe(true);
  expect(toggle().disabled).toBe(true);
  expect(dialog().textContent).toContain("Hanya pembuat task atau admin yang bisa mengubahnya.");
  await click(button("Salin tautan")!);
  expect(copied).toEqual([URL_A]);
});

test("an archived project: cannot be switched on; an existing link can be switched off", async () => {
  await show({ archived: true });
  expect(toggle().disabled).toBe(true);
  act(() => root.unmount());
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state = { is_public: true, url: URL_A };
  await show({ archived: true });
  expect(toggle().disabled).toBe(false);
});

test("a refusal is shown and the switch stays", async () => {
  refuse = "Permintaan intake tidak bisa dibagikan.";
  await show();
  await click(toggle());
  expect(dialog().querySelector("[role=alert]")!.textContent).toContain("Permintaan intake tidak bisa dibagikan.");
  expect(toggle().checked).toBe(false);
});
