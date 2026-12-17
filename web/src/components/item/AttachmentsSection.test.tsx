import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetUploadsForTest } from "@/lib/attachments";
import { FakeXHR, xhrs } from "@/lib/attachments.fakeXhr";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Attachment, Item, Member, Project, Snapshot } from "@/lib/types";
import { AttachmentsSection, AttachNotice } from "./AttachmentsSection";
import { CommentEditor } from "./CommentEditor";
import { usePasteToAttach } from "./usePasteToAttach";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const members: Member[] = [{ id: "u-me", name: "Rina", email: "rina@x.test", role: "admin" } as unknown as Member];

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1", project_id: "p1", number: 1, key: "TK-1", type: "task", title: "Kasir", status_id: "s1", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

function att(id: string, over: Partial<Attachment> = {}): Attachment {
  return {
    id, item_id: "i1", file_name: `${id}.png`, content_type: "image/png", size_bytes: 2516582, width: 640, height: 480, has_preview: true,
    uploader_user_id: "u-me", created_at: "2026-12-11T01:00:00Z", ...over,
  };
}

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let sync: ProjectSync;
let list: Attachment[] | { status: number; body: unknown };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient();
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: [], labels: [], members, items: [item()], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
  list = [];
  fetchMock = vi.fn(() => {
    const body = Array.isArray(list) ? { attachments: list } : list.body;
    const status = Array.isArray(list) ? 200 : list.status;
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  });
  vi.stubGlobal("fetch", fetchMock);
  xhrs.length = 0;
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  resetUploadsForTest();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}

function Panel({ it, writable, folded = false }: { it: Item; writable: boolean; folded?: boolean }) {
  const [open, setOpen] = useState(!folded);
  const paste = usePasteToAttach(it.id, writable);
  return (
    <div {...paste.panelProps}>
      <AttachmentsSection item={it} members={members} sync={sync} open={open} onToggle={() => setOpen((o) => !o)} onReveal={() => setOpen(true)} writable={writable} disabled={false} dragging={paste.dragging} />
      <CommentEditor members={members} label="Tulis komentar" onSubmit={() => {}} onEditor={() => {}} />
      <AttachNotice notice={paste.notice} onView={() => {}} onDismiss={paste.dismiss} />
    </div>
  );
}

async function render(it: Item = item(), writable = true, folded = false) {
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Panel it={it} writable={writable} folded={folded} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const section = () => host.querySelector<HTMLElement>('[data-panel-section="Lampiran"]');
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === name);

function choose(files: File[]) {
  const input = section()!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
}

function paste(target: Element, data: { files?: File[]; text?: string }) {
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", {
    value: {
      files: data.files ?? [],
      items: [],
      types: [...(data.files?.length ? ["Files"] : []), ...(data.text ? ["text/plain"] : [])],
      getData: (t: string) => (t === "text/plain" ? (data.text ?? "") : ""),
    },
  });
  act(() => target.dispatchEvent(ev));
  return ev;
}

test("upload shows 'nama.png · Mengunggah… 45%' as a progressbar; Batal aborts the request", async () => {
  await render();
  expect(section()!.textContent).toContain("Seret file ke sini atau pilih file · maks. 20 MB per file.");
  choose([new File(["x"], "nama.png", { type: "image/png" })]);
  act(() => xhrs[0].progress(45, 100));
  const bar = host.querySelector('[role="progressbar"]')!;
  expect(bar.textContent).toBe("nama.png · Mengunggah… 45%");
  expect(bar.getAttribute("aria-valuenow")).toBe("45");
  act(() => button("Batal")!.click());
  expect(xhrs[0].aborted).toBe(true);
  await settle();
  expect(host.querySelector('[role="progressbar"]')).toBeNull();
  expect(section()!.querySelector("[data-upload-failed]")).toBeNull();
});

test("a 413 shows 'Ukuran file maksimal 20 MB.' with Coba lagi", async () => {
  await render();
  choose([new File(["x"], "video.mp4", { type: "video/mp4" })]);
  act(() => xhrs[0].respond(413, { error: { code: "file_too_large", message: "Ukuran file maksimal 20 MB." } }));
  await settle();
  const row = section()!.querySelector('[data-upload-failed]')!;
  expect(row.textContent).toContain("video.mp4");
  expect(row.textContent).toContain("Ukuran file maksimal 20 MB.");
  act(() => button("Coba lagi")!.click());
  expect(xhrs).toHaveLength(2);
});

test("pasting an image in the comment editor uploads it and announces 'Gambar ditambahkan sebagai lampiran task, bukan di komentar.'", async () => {
  await render();
  const pm = host.querySelector('[aria-label="Tulis komentar"]')!;
  const ev = paste(pm, { files: [new File(["x"], "image.png", { type: "image/png" })] });
  expect(ev.defaultPrevented).toBe(true);
  expect(xhrs).toHaveLength(1);
  expect(xhrs[0].headers["X-File-Name"]).toMatch(/^tempel-\d{8}-\d{6}\.png$/);
  expect(host.querySelector('[role="status"][data-attach-notice]')!.textContent).toContain("Gambar ditambahkan sebagai lampiran task, bukan di komentar.");
  expect(button("Lihat lampiran")).toBeDefined();
});

test("pasting an image elsewhere in the panel announces 'Gambar ditambahkan sebagai lampiran.'", async () => {
  await render();
  paste(section()!, { files: [new File(["x"], "image.png", { type: "image/png" })] });
  expect(xhrs).toHaveLength(1);
  expect(host.querySelector("[data-attach-notice]")!.textContent).toContain("Gambar ditambahkan sebagai lampiran.");
});

test("pasting plain text never uploads", async () => {
  await render();
  const pm = host.querySelector('[aria-label="Tulis komentar"]')!;
  paste(pm, { text: "Halo semua" });
  expect(xhrs).toHaveLength(0);
  expect(host.querySelector("[data-attach-notice]")!.textContent).toBe("");
  expect(pm.textContent).toContain("Halo semua"); // the editor got it
  // Text with a picture of itself (a word processor's copy) is text too.
  paste(pm, { text: "Halo", files: [new File(["x"], "image.png", { type: "image/png" })] });
  expect(xhrs).toHaveLength(0);
  expect(pm.textContent).toContain("Halo semuaHalo");
});

test("uploads_disabled hides the section", async () => {
  list = { status: 503, body: { error: { code: "uploads_disabled", message: "Lampiran tidak tersedia di server ini." } } };
  await render(item({ attachment_count: 2 }));
  expect(section()).toBeNull();
});

test("an upload answered 503 uploads_disabled hides the section too", async () => {
  await render();
  choose([new File(["x"], "a.png", { type: "image/png" })]);
  act(() => xhrs[0].respond(503, { error: { code: "uploads_disabled", message: "Lampiran tidak tersedia di server ini." } }));
  await settle();
  expect(section()).toBeNull();
});

test("images are a thumbnail grid (only /thumb as src), other files are rows with size and uploader", async () => {
  list = [att("a1"), att("a2", { file_name: "notes.pdf", content_type: "application/pdf", has_preview: false, width: null, height: null, size_bytes: 900 })];
  await render(item({ attachment_count: 2 }));
  expect(section()!.querySelector("h3")!.textContent).toContain("Lampiran · 2");
  const imgs = [...section()!.querySelectorAll("img")];
  expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["/api/attachments/a1/thumb"]);
  expect(imgs[0].getAttribute("alt")).toBe("a1.png");
  const row = section()!.querySelector('[data-attachment-row="a2"]')!;
  expect(row.textContent).toContain("notes.pdf");
  expect(row.textContent).toContain("900 B");
  expect(row.textContent).toContain("Rina");
});

test("the list follows attachment events of this task only", async () => {
  list = [att("a1")];
  await render(item({ attachment_count: 1 }));
  const e = (seq: number, type: string, payload: unknown) => ({ seq, type, entity_id: null, version: 1, client_mutation_id: null, actor_user_id: "u2", payload });
  act(() => sync.onEvent(e(2, "attachment.created", { attachment: att("a9", { file_name: "baru.png" }), attachment_count: 2 })));
  act(() => sync.onEvent(e(3, "attachment.created", { attachment: att("x1", { item_id: "other" }), attachment_count: 1 })));
  await settle();
  expect([...section()!.querySelectorAll("img")].map((i) => i.getAttribute("alt"))).toEqual(["a1.png", "baru.png"]);
  act(() => sync.onEvent(e(4, "attachment.deleted", { id: "a1", item_id: "i1", attachment_count: 1 })));
  await settle();
  expect([...section()!.querySelectorAll("img")].map((i) => i.getAttribute("alt"))).toEqual(["baru.png"]);
});

test("a failed list shows 'Lampiran tidak bisa dimuat.' with Coba lagi", async () => {
  list = { status: 500, body: { error: { code: "internal", message: "x" } } };
  await render(item({ attachment_count: 1 }));
  await settle();
  await act(async () => await new Promise((r) => setTimeout(r, 1100))); // one retry
  await settle();
  expect(section()!.textContent).toContain("Lampiran tidak bisa dimuat.");
  list = [att("a1")];
  act(() => button("Coba lagi")!.click());
  await settle();
  expect(section()!.querySelectorAll("img")).toHaveLength(1);
});

test("archived task: no drop area, no upload, no paste upload; the menu offers Unduh only", async () => {
  list = [att("a1")];
  await render(item({ attachment_count: 1, archived_at: "2026-12-11T00:00:00Z" }), false);
  expect(section()!.textContent).not.toContain("Seret file");
  expect(section()!.querySelector('input[type="file"]')).toBeNull();
  paste(section()!, { files: [new File(["x"], "image.png", { type: "image/png" })] });
  expect(xhrs).toHaveLength(0);
});

test("an archived task without attachments shows no section", async () => {
  await render(item({ archived_at: "2026-12-11T00:00:00Z" }), false);
  expect(section()).toBeNull();
});

test("the editors never take an image paste themselves, even where the panel does not upload it (archived)", async () => {
  await render(item({ archived_at: "2026-12-11T00:00:00Z" }), false);
  const pm = host.querySelector('[aria-label="Tulis komentar"]')!;
  const ev = paste(pm, { files: [new File(["x"], "image.png", { type: "image/png" })] });
  expect(xhrs).toHaveLength(0);
  expect(ev.defaultPrevented).toBe(true); // FILE_GUARD: swallowed, nothing inserted
  expect(pm.textContent).toBe("");
});

test("a new upload unfolds a folded section (phones start folded)", async () => {
  list = [att("a1")];
  await render(item({ attachment_count: 1 }), true, true);
  const head = section()!.querySelector<HTMLButtonElement>("h3 button")!;
  expect(head.getAttribute("aria-expanded")).toBe("false");
  paste(section()!, { files: [new File(["x"], "image.png", { type: "image/png" })] });
  await settle();
  expect(head.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector('[role="progressbar"]')).not.toBeNull();
});

test("an event that lands while the list is being fetched is not lost when the (older) answer arrives", async () => {
  let release!: (r: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (release = r)));
  await render(item({ attachment_count: 1 }));
  const e = { seq: 2, type: "attachment.created", entity_id: null, version: 1, client_mutation_id: null, actor_user_id: "u2", payload: { attachment: att("a9", { file_name: "baru.png" }), attachment_count: 2 } };
  list = [att("a1"), att("a9", { file_name: "baru.png" })]; // the server's state after the event
  act(() => sync.onEvent(e));
  // The first answer was read before the upload committed.
  await act(async () => release(new Response(JSON.stringify({ attachments: [att("a1")] }), { status: 200, headers: { "Content-Type": "application/json" } })));
  await settle();
  expect([...section()!.querySelectorAll("img")].map((i) => i.getAttribute("alt"))).toEqual(["a1.png", "baru.png"]);
});

function drag(target: Element, type: string) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files: [new File(["x"], "a.png", { type: "image/png" })], dropEffect: "" } });
  act(() => target.dispatchEvent(ev));
  return ev;
}

test("a read-only panel refuses a file drop (no upload) without letting the browser open the file", async () => {
  list = [att("a1")];
  await render(item({ attachment_count: 1, archived_at: "2026-12-11T00:00:00Z" }), false);
  expect(drag(section()!, "dragover").defaultPrevented).toBe(true);
  expect(drag(section()!, "drop").defaultPrevented).toBe(true);
  expect(xhrs).toHaveLength(0);
});

test("Batal goes at 100% (the body is sent; the api may already have it)", async () => {
  await render();
  choose([new File(["x"], "nama.png", { type: "image/png" })]);
  act(() => xhrs[0].progress(100, 100));
  expect(host.querySelector('[role="progressbar"]')!.textContent).toBe("nama.png · Mengunggah… 100%");
  expect(button("Batal")).toBeUndefined();
});

test("at 50 attachments the drop area becomes the limit note, without the file button", async () => {
  list = Array.from({ length: 50 }, (_, i) => att(`p${i}`, { file_name: `p${i}.pdf`, content_type: "application/pdf", has_preview: false }));
  await render(item({ attachment_count: 50 }));
  expect(section()!.textContent).toContain("Sudah 50 lampiran, batas per task. Hapus salah satu untuk menambah.");
  expect(section()!.textContent).not.toContain("Seret file");
  expect(section()!.querySelector('input[type="file"]')).toBeNull();
});

test("a thumbnail that fails to load becomes a neutral file tile; the menu sits over the tile, the name takes the full width", async () => {
  list = [att("a1")];
  await render(item({ attachment_count: 1 }));
  const tile = section()!.querySelector('[data-attachment-tile="a1"]')!;
  const trigger = tile.querySelector('button[aria-label="Aksi untuk a1.png"]')!.className;
  expect(trigger).toContain("absolute right-1 top-1 size-11 rounded-full bg-surface/90");
  // Hover and keyboard focus show on it (T29 review).
  expect(trigger).toContain("hover:bg-surface");
  expect(trigger).toContain("focus-visible:ring-2");
  act(() => tile.querySelector("img")!.dispatchEvent(new Event("error")));
  expect(tile.querySelector("img")).toBeNull();
  expect(tile.querySelector("[data-thumb-broken]")).not.toBeNull();
  expect(tile.querySelector("button")!.getAttribute("aria-label")).toBe("a1.png");
});

test("the paste notice keeps its 8 s while the panel re-renders, then goes", async () => {
  await render();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    paste(section()!, { files: [new File(["x"], "image.png", { type: "image/png" })] });
    act(() => vi.advanceTimersByTime(5000));
    act(() => xhrs[0].progress(50, 100)); // re-renders the panel
    act(() => vi.advanceTimersByTime(3100));
    expect(host.querySelector("[data-attach-notice]")!.textContent).toBe("");
  } finally {
    vi.useRealTimers();
  }
});
