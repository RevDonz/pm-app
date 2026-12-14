import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PageRevision } from "@/lib/pages";
import { PageHistorySheet } from "./PageHistorySheet";
import { BUDI, expectSafeDom, goFile, members } from "./pageTestkit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE =
  "Riwayat menyimpan isi sebelum perubahan, paling sering setiap 10 menit dan setiap kali isi berkurang banyak, selama 30 hari. Untuk mengembalikan isi, salin bagian yang dibutuhkan.";
/** The shape of GET /api/pages/{id}/revisions (TestRevisionsListAndPreview). */
const rev = (id: string, created_at: string, ...names: string[]): PageRevision => ({ id, created_at, editors: names.map((name, i) => ({ id: `${id}-${i}`, name })) });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notFound = () => json({ error: { code: "page_not_found", message: "Halaman tidak ditemukan." } }, 404);

let host: HTMLDivElement;
let root: Root;
let onClose: () => void;
let returnFocus: () => void;
let revisions: () => Response | Promise<Response>;
let revision: (id: string) => Response | Promise<Response>;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-16T03:00:00Z"), toFake: ["Date"] });
  onClose = vi.fn();
  returnFocus = vi.fn();
  revisions = () => json({ revisions: [rev("r2", "2026-12-15T07:00:00Z", "Budi", "Sari"), rev("r1", "2026-12-14T01:30:00Z")] });
  revision = (id) =>
    json({
      revision: { id, page_id: "a", created_at: "2026-12-15T07:00:00Z" },
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `Isi ${id} ` }, { type: "mention", attrs: { id: BUDI, label: "Admin palsu" } }] }] },
    });
  vi.stubGlobal("fetch", (url: string) => Promise.resolve(url.startsWith("/api/page-revisions/") ? revision(url.split("/").at(-1)!) : revisions()));
  writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function settle(n = 4) {
  for (let i = 0; i < n; i++) await act(async () => await new Promise((r) => setTimeout(r, 20)));
}
async function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <PageHistorySheet page={{ id: "a", title: "Notulen" }} members={members} onClose={onClose} returnFocus={returnFocus} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const sheet = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const row = (id: string) => sheet().querySelector<HTMLButtonElement>(`[data-revision="${id}"]`)!;
const button = (name: string) => [...sheet().querySelectorAll("button")].find((b) => b.textContent === name)!;
async function preview(id: string) {
  act(() => row(id).click());
  await act(async () => void (await import("./PageContent"))); // the preview loads its renderer on first use
  await settle();
}

test("history lists revisions newest first with editor names; preview renders read-only and copies text", async () => {
  await open();
  expect(sheet().querySelector("h2")?.textContent).toBe("Riwayat");
  expect(sheet().textContent).toContain("Notulen");
  expect(sheet().textContent).toContain(NOTE);
  // An editor without an account any more is not in the answer: nobody left, only the time.
  expect([...sheet().querySelectorAll("[data-revision]")].map((b) => b.textContent)).toEqual(["Sel 15 Des, 14.00 · Budi, Sari", "Sen 14 Des, 08.30"]);

  await preview("r2");
  expect(sheet().querySelector("[data-revision-content]")?.textContent).toBe("Isi r2 @Budi Santoso");
  expect(sheet().querySelector("[contenteditable=true]")).toBeNull();
  expect(sheet().querySelector("h3")?.textContent).toBe("Sel 15 Des, 14.00 · Budi, Sari");
  expect(document.activeElement).toBe(sheet().querySelector("h3"));
  await act(async () => button("Salin isi sebagai teks").click());
  expect(writeText).toHaveBeenCalledWith("Isi r2 @Budi Santoso");
  expect(sheet().querySelector("[role=status]")?.textContent).toBe("Isi disalin.");

  // Back: the row it came from has the focus.
  act(() => button("Riwayat").click());
  await settle();
  expect(document.activeElement).toBe(row("r2"));
});

test("empty and failed states of trash, history and preview use the spec copy", async () => {
  let free!: () => void;
  const gate = new Promise<void>((r) => (free = r));
  revisions = async () => {
    await gate;
    return json({}, 500);
  };
  await open();
  expect(sheet().querySelectorAll("[data-skeleton-row]")).toHaveLength(5);
  free();
  await settle();
  expect(sheet().querySelector("[role=alert]")?.textContent).toContain("Riwayat tidak bisa dimuat.");
  revisions = () => json({ revisions: [] });
  act(() => button("Coba lagi").click());
  await settle();
  expect(sheet().textContent).toContain("Belum ada riwayat. Riwayat pertama disimpan saat halaman diedit lagi setelah 10 menit.");
  expect(sheet().textContent).toContain(NOTE);
});

test("a revision that cannot be opened: 'Revisi tidak bisa dibuka.' with a retry; one that is gone leaves the list on the way back", async () => {
  revision = () => json({}, 500);
  await open();
  await preview("r1");
  expect(sheet().querySelector("[role=alert]")?.textContent).toBe("Revisi tidak bisa dibuka.Coba lagi");
  expect([...sheet().querySelectorAll("button")].some((b) => b.textContent === "Salin isi sebagai teks")).toBe(false);
  revision = notFound;
  act(() => button("Coba lagi").click());
  await settle();
  expect(sheet().querySelector("[role=alert]")?.textContent).toBe("Revisi tidak bisa dibuka.Revisi ini sudah tidak ada.Coba lagi");
  revisions = () => json({ revisions: [rev("r2", "2026-12-15T07:00:00Z", "Budi")] });
  act(() => button("Riwayat").click());
  await settle();
  expect(sheet().querySelectorAll("[data-revision]")).toHaveLength(1);
  expect(sheet().contains(document.activeElement)).toBe(true);
});

test("the preview never runs what is stored: hostile content comes out as plain, allowed markup", async () => {
  revision = (id) => json({ revision: { id, page_id: "a", created_at: "2026-12-15T07:00:00Z" }, content: JSON.parse(goFile("testdata/pagedoc/hostile.json")) });
  await open();
  await preview("r2");
  const content = sheet().querySelector("[data-revision-content]")!;
  expect(content.textContent).toContain("klik di sini");
  expectSafeDom(content);
});

test("an empty revision says so and has nothing to copy; a refused clipboard is said too", async () => {
  revision = (id) => json({ revision: { id, page_id: "a", created_at: "2026-12-15T07:00:00Z" }, content: id === "r1" ? { type: "doc" } : { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] } });
  await open();
  await preview("r1");
  expect(sheet().querySelector("[data-revision-content]")?.textContent).toBe("Halaman masih kosong saat itu.");
  expect(button("Salin isi sebagai teks")).toBeUndefined();
  act(() => button("Riwayat").click());
  await settle();
  await preview("r2");
  writeText.mockRejectedValueOnce(new Error("denied"));
  await act(async () => button("Salin isi sebagai teks").click());
  expect(sheet().querySelector("[role=status]")?.textContent).toBe("Isi tidak bisa disalin. Pilih teksnya, lalu salin sendiri.");
});

test("200 revisions all show; closing gives the focus back", async () => {
  revisions = () => json({ revisions: Array.from({ length: 200 }, (_, i) => rev(`r${i}`, new Date(Date.parse("2026-12-15T07:00:00Z") - i * 3_600_000).toISOString(), "Budi")) });
  await open();
  expect(sheet().querySelectorAll("[data-revision]")).toHaveLength(200);
  act(() => void sheet().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(onClose).toHaveBeenCalledTimes(1);
  act(() => root.render(null));
  await settle();
  expect(returnFocus).toHaveBeenCalledTimes(1);
});
