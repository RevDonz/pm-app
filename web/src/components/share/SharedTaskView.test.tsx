import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SharedPageView } from "./SharedPageView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/dynamic", () => ({ default: () => () => null }));

const TOKEN = "t".repeat(43);
const IMG = "0199a000-0000-7000-8000-000000000001";
const DOC = "0199a000-0000-7000-8000-000000000002";
const task = {
  kind: "task", key: "TK-7", title: "Laporan harian", status: "started", due_date: "2026-12-31",
  subtasks: { done: 3, total: 5 },
  description: {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Isi task" }] },
      { type: "image", attrs: { id: IMG } },
    ],
  },
  attachments: [
    { id: IMG, file_name: "layar.png", size_bytes: 900, has_preview: true },
    { id: DOC, file_name: "catatan.pdf", size_bytes: 2516582, has_preview: false },
  ],
};

let host: HTMLDivElement;
let root: Root;
let answer: { status: number; body: unknown };

beforeEach(() => {
  answer = { status: 200, body: task };
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function show() {
  act(() => root.render(<SharedPageView token={TOKEN} sub={null} />));
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 10)));
}
const files = () => `/api/share/${TOKEN}/files`;

test("a shared task: key, title, status, due date, progress, description and files", async () => {
  await show();
  expect(host.querySelector("h1")!.textContent).toBe("Laporan harian");
  expect(host.textContent).toContain("TK-7");
  expect(host.textContent).toContain("Sedang dikerjakan");
  expect(host.textContent).toContain("31 Des 2026");
  expect(host.textContent).toContain("Progres subtask: 3 dari 5 selesai");
  expect(host.textContent).toContain("Isi task");
  expect(host.querySelector(`img[src="${files()}/${IMG}"]`)!.getAttribute("alt")).toBe("layar.png");
  expect([...host.querySelectorAll("h2")].map((h) => h.textContent)).toContain("Lampiran");
  expect(host.querySelector(`img[src="${files()}/${IMG}/thumb"]`)).not.toBeNull();
  expect(host.querySelector(`img[src="${files()}/${DOC}/thumb"]`)).toBeNull();
  const down = [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  expect(down).toEqual([`${files()}/${IMG}`, `${files()}/${DOC}`]);
  expect(host.textContent).toContain("2,4 MB");
  expect(document.title).toContain("Laporan harian");
});

test("without description, due date, sub-tasks or files nothing stands in for them", async () => {
  answer.body = { ...task, description: null, due_date: null, subtasks: null, attachments: [] };
  await show();
  expect(host.textContent).toContain("Tidak ada deskripsi.");
  expect(host.textContent).not.toContain("Progres subtask");
  expect(host.textContent).not.toContain("Tenggat");
  expect(host.querySelector("h2")).toBeNull();
});

test("a description of empty paragraphs is no description", async () => {
  answer.body = { ...task, description: { type: "doc", content: [{ type: "paragraph" }] } };
  await show();
  expect(host.textContent).toContain("Tidak ada deskripsi.");
});

test("a dead link says so", async () => {
  answer = { status: 404, body: { error: { code: "share_not_found", message: "Halaman tidak tersedia." } } };
  await show();
  expect(host.textContent).toContain("Tautan ini sudah dimatikan.");
});

test("a picture opens to be seen, with its name and a download; other files only download", async () => {
  const second = "0199a000-0000-7000-8000-000000000003";
  answer = { status: 200, body: { ...task, attachments: [...task.attachments, { id: second, file_name: "foto.jpg", size_bytes: 100, has_preview: true }] } };
  await show();
  const open = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Lihat ${name}"]`);
  expect(open("catatan.pdf")).toBeNull();
  await act(async () => open("layar.png")!.click());
  const dialog = () => document.querySelector('[role="dialog"]')!;
  const shown = () => dialog().querySelector("img")!.getAttribute("src");
  const next = () => dialog().querySelector<HTMLButtonElement>('button[aria-label="Gambar berikutnya"]')!;
  expect(shown()).toBe(`${files()}/${IMG}`);
  expect(dialog().textContent).toContain("layar.png");
  expect(dialog().querySelector("a[download]")!.getAttribute("href")).toBe(`${files()}/${IMG}`);
  await act(async () => next().click());
  expect(shown()).toBe(`${files()}/${second}`);
  await act(async () => next().click()); // round to the first again
  expect(shown()).toBe(`${files()}/${IMG}`);
  await act(async () => void dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(shown()).toBe(`${files()}/${second}`);
});
