import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Profiler, StrictMode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { RouteProjectContext } from "@/components/project/routeProject";
import { TooltipProvider } from "@/components/ui/Tooltip";
import { deletePage, setNewPage, takeNewPage } from "@/lib/pages";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Member, PageMeta, Project, Snapshot, User } from "@/lib/types";
import { unsentPages } from "@/lib/unsentPages";
import { UserProvider } from "@/lib/user-context";
import { FakeCollab, lines, tokenFor, type } from "./collabTestkit";
import { PageEditor } from "./PageEditor";
import { DELETE_HELP } from "./PageRowMenu";
import { PagesShellContext } from "./pagesShellContext";
import { BUDI, member, SARI as ME } from "./pageTestkit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ push: vi.fn(), sync: null as unknown, presence: vi.fn(), askDelete: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/lib/sync/useProject", () => ({
  useProject: () => {
    const sync = h.sync as ProjectSync;
    return { ...useSyncExternalStore(sync.subscribe, sync.getState, sync.getState), sync };
  },
}));
vi.mock("@/lib/sync/socket", () => ({ openProject: () => h.sync, setPagePresence: h.presence }));

const PAGE = "01937a2c-1b2c-7d3e-8f40-000000000001";
const PARENT = "01937a2c-1b2c-7d3e-8f40-000000000002";
const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const user = { id: ME, email: "m@x.test", name: "Sari", handle: "sari", role: "member", avatar_color: "#047857", theme: "system", email_notifications: true } as User;
const meta = (over: Partial<PageMeta> = {}): PageMeta => ({
  id: PAGE, project_id: "p1", parent_id: null, title: "Notulen", sort_key: "a0", version: 1, content_rev: 0, has_content: false, created_by: ME, created_at: "2026-12-12T01:00:00Z",
  updated_by: ME, updated_at: "2026-12-12T03:00:00Z", content_updated_by: null, content_updated_at: null, ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refused = (status: number, code: string, message = "x") => json({ error: { code, message } }, status);
const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let server: FakeCollab;
let seq: number;
let calls: { what: string; body?: unknown }[];
let answers: Record<string, (init: RequestInit) => Response | Promise<Response>>;
let content: unknown;
let mode: "write" | "read";
let width: number;

beforeAll(async () => {
  await import("./CollabEditor"); // the chunk
  // jsdom has no layout; ProseMirror asks for it when the editor has the focus.
  document.elementFromPoint ??= () => null;
  const none = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect;
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = none;
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "requestAnimationFrame", "cancelAnimationFrame"] });
  server = new FakeCollab();
  width = 1440;
  mode = "write";
  content = null;
  calls = [];
  answers = {};
  h.push.mockReset();
  h.presence.mockReset();
  h.askDelete.mockReset();
  window.matchMedia = ((q: string) => {
    const max = /max-width: (\d+)px/.exec(q);
    return { matches: !max || width <= Number(max[1]), addEventListener: () => {}, removeEventListener: () => {} };
  }) as unknown as typeof window.matchMedia;
  vi.stubGlobal("WebSocket", server.WebSocket);
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const what = url.endsWith("/collab-token") ? "token" : url.endsWith("/revisions") ? "revisions" : url.endsWith("/share") ? "share" : `${init.method ?? "GET"}`;
    calls.push({ what, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (answers[what]) return Promise.resolve(answers[what](init));
    if (what === "token") return Promise.resolve(json({ token: tokenFor(ME), expires_at: "", url: "/collab", document: `page:${PAGE}`, mode }));
    if (what === "PATCH") return Promise.resolve(json({ page: meta({ version: 100 + calls.length, title: JSON.parse(String(init.body)).title }) }));
    return Promise.resolve(json({ page: meta(), content, mode }));
  });
  sync = new ProjectSync("p1", ME);
  h.sync = sync;
  seq = 1;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  await later(50);
  unsentPages.dropAll();
  server.stop();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
  takeNewPage(null);
});

const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
function load(pages: PageMeta[] = [meta()], members: Member[] = [member(ME, "Sari", "#047857"), member(BUDI, "Budi")]) {
  act(() => sync.setSnapshot({ project, statuses: [], labels: [], items: [], members, pages, protocol: 4, seq } as unknown as Snapshot));
}
const event = (typ: string, p: Partial<PageMeta> & { id: string }, actor = BUDI, cmid: string | null = null) =>
  act(() => sync.onEvent({ seq: ++seq, type: typ, entity_id: p.id, version: p.version ?? null, client_mutation_id: cmid, actor_user_id: actor, payload: p } as never));
function render({ archived = false, strict = false, admin = false, onRender }: { archived?: boolean; strict?: boolean; admin?: boolean; onRender?: (id: string) => void } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={qc}>
      <UserProvider value={admin ? { ...user, role: "admin" } : user}>
        <TooltipProvider>
          <RouteProjectContext.Provider value={{ project, archived }}>
            <Profiler id="page" onRender={(id) => onRender?.(id)}>
              <PagesShellContext.Provider value={{ askDelete: h.askDelete }}>
                <PageEditor key={PAGE} pageId={PAGE} />
              </PagesShellContext.Provider>
            </Profiler>
          </RouteProjectContext.Provider>
        </TooltipProvider>
      </UserProvider>
    </QueryClientProvider>
  );
  act(() => root.render(strict ? <StrictMode>{tree}</StrictMode> : tree));
}
async function opened(o: Parameters<typeof render>[0] = {}) {
  load();
  render(o);
  await later(100);
  return box()!;
}
const $ = <T extends HTMLElement>(q: string) => document.querySelector<T>(q);
const box = () => $<HTMLElement>('[role="textbox"][aria-label="Isi halaman"]');
const editorOf = (el: HTMLElement) => (el as unknown as { editor: import("@tiptap/core").Editor }).editor;
const chip = () => $("[data-editor-status]")?.textContent ?? null;
const said = () => $("[data-editor-announce]")!.textContent;
const banner = () => $("[data-editor-banner]");
const dialog = () => $('[role="alertdialog"]');
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button, [role=menuitem]")].find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name)!;
const title = () => $<HTMLTextAreaElement>("[data-page-title]")!;
function enter(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const write = (text: string) => act(() => void editorOf(box()!).commands.insertContentAt(1, text));
function clipboard(ok = true) {
  const texts: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => (ok ? void texts.push(t) : Promise.reject(new Error("no"))) } });
  return texts;
}

describe("export", () => {
  const openMenu = async () => {
    act(() => void button("Aksi halaman").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await later(50);
  };
  /** Desktop: the choices are in the "Ekspor" submenu; on a phone they are in the menu itself. */
  const openExport = async () => {
    const trigger = [...document.querySelectorAll<HTMLElement>('[role="menuitem"][aria-haspopup="menu"]')].find((m) => m.textContent === "Ekspor");
    if (!trigger) return;
    act(() => void trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
    await later(50);
  };
  const ITEMS = ["Markdown (.md)", "Teks (.txt)", "PDF (cetak)"];
  /** What is saved: the file name and its text. */
  function downloads() {
    const files: { name: string; blob: Blob }[] = [];
    let blob: Blob;
    URL.createObjectURL = (b) => ((blob = b as Blob), "blob:x");
    URL.revokeObjectURL = () => {};
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      files.push({ name: this.download, blob });
    });
    return files;
  }
  const read = (b: Blob) =>
    new Promise<string>((done) => {
      const r = new FileReader();
      r.onload = () => done(r.result as string);
      r.readAsText(b);
    });
  const save = async (item: string) => {
    await openMenu();
    await openExport();
    act(() => button(item).click());
    await later(50);
  };
  afterEach(() => void vi.restoreAllMocks());

  test("downloads what is on screen, also what is not saved yet", async () => {
    const files = downloads();
    await opened();
    write("belum tersimpan");
    enter(title(), "Judul baru");
    await save("Markdown (.md)");
    await save("Teks (.txt)");
    expect(files.map((f) => f.name)).toEqual(["Judul baru.md", "Judul baru.txt"]);
    expect(await read(files[0].blob)).toBe("# Judul baru\n\nbelum tersimpan\n");
    expect(await read(files[1].blob)).toBe("Judul baru\n\nbelum tersimpan\n");
  });

  test("an archived, read-only page: the stored copy while collab is off", async () => {
    const files = downloads();
    answers.token = () => refused(503, "collab_disabled");
    content = { type: "doc", content: [para("isi lama")] };
    await opened({ archived: true });
    await later(100);
    await save("Teks (.txt)");
    expect(await read(files[0].blob)).toBe("Notulen\n\nisi lama\n");
  });

  test("not offered while there is no text on screen", async () => {
    server.down = true;
    load();
    render();
    await later(100);
    await openMenu();
    for (const item of ITEMS) expect(button(item)).toBeUndefined();
  });

  test("Cetak and the browser's own print draw the same copy; leaving the page takes it away", async () => {
    window.print = vi.fn();
    await opened();
    write("untuk dicetak");
    await save("PDF (cetak)");
    expect(window.print).toHaveBeenCalledTimes(1);
    expect($("[data-print-root]")!.textContent).toBe("Notulenuntuk dicetak");
    window.dispatchEvent(new Event("afterprint"));
    write("lagi ");
    window.dispatchEvent(new Event("beforeprint")); // Ctrl+P
    expect($("[data-print-root]")!.textContent).toBe("Notulenlagi untuk dicetak");
    act(() => root.render(null));
    expect($("[data-print-root]")).toBeNull();
  });
});

describe("opening", () => {
  test("a skeleton at first; the REST fallback is display-only: after collab syncs, the document equals the server state, no duplicated paragraphs", async () => {
    type(server.doc, "halo");
    type(server.doc, "tim");
    const before = server.text();
    content = { type: "doc", content: [para("halo"), para("tim")] };
    server.down = true;
    load();
    render();
    await later(2_900);
    expect($("[data-page-skeleton]")).not.toBeNull();
    expect(calls.map((c) => c.what)).not.toContain("GET");
    await later(300);
    expect($("[data-page-skeleton]")).toBeNull();
    expect(host.textContent).toContain("halotim");
    expect(box()).toBeNull(); // nothing to type in yet
    expect(chip()).toBe("Menyambungkan… Isi ditampilkan hanya baca sampai tersambung.");
    server.down = false;
    await later(4_200);
    expect([...box()!.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["halo", "tim"]);
    expect(box()!.getAttribute("contenteditable")).toBe("true");
    expect(chip()).toBe("Tersimpan");
    await later(5_000);
    expect(server.text()).toBe(before);
    expect(server.sockets.at(-1)!.received.filter((t) => t === 0)).toHaveLength(2); // the handshake, not one update
  });

  test("503 collab_disabled → read mode chip, no provider", async () => {
    answers.token = () => refused(503, "collab_disabled");
    content = { type: "doc", content: [para("isi lama")] };
    load();
    render();
    await later(50);
    expect(chip()).toBe("Mode baca: edit bersama sedang tidak tersedia.");
    expect(host.textContent).toContain("isi lama");
    expect(server.sockets).toEqual([]);
    expect(box()).toBeNull();
  });

  test("the api cannot be reached: 'Halaman tidak bisa dibuka.' with a retry; a 404: 'Halaman tidak ditemukan.'", async () => {
    answers.token = () => refused(500, "internal");
    answers.GET = () => refused(500, "internal");
    load();
    render();
    await later(3_200);
    expect($('[role="alert"]')!.textContent).toContain("Halaman tidak bisa dibuka.");
    answers.GET = () => refused(404, "page_not_found");
    act(() => button("Coba lagi").click());
    await later(50);
    expect($('[role="alert"]')!.textContent).toBe("Halaman tidak ditemukan.");
  });

  test("a page the project does not have: no connection, a way back", async () => {
    load([]);
    render();
    await later(100);
    expect($("h2")!.textContent).toBe("Halaman tidak ditemukan.");
    expect($("a")!.getAttribute("href")).toBe("/p/BIL/pages");
    expect(calls).toEqual([]);
    expect(h.presence).not.toHaveBeenCalled();
  });

  test("a new page: the focus is in the title, the empty text shows its hint, Enter goes there", async () => {
    setNewPage(PAGE);
    load([meta({ title: "" })]);
    render();
    await later(100);
    expect(document.activeElement).toBe(title());
    expect(title().placeholder).toBe("Tanpa judul");
    expect(box()!.querySelector("p")!.dataset.placeholder).toBe("Mulai menulis… Ketik @ untuk menyebut anggota tim.");
    act(() => void title().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(box());
    await later(300);
    expect(server.text()).toBe(""); // opening and focusing writes nothing
  });

  test("otherwise the focus goes to the start of the page only when it would be nowhere, and opens no keyboard", async () => {
    await opened();
    expect(document.activeElement).toBe($("h2"));
    expect($("h2")!.textContent).toBe("Notulen");
  });

  test("breadcrumb: Halaman › parent › title", async () => {
    load([meta({ parent_id: PARENT }), meta({ id: PARENT, title: "Rapat" })]);
    render();
    const nav = $("nav")!;
    expect([...nav.querySelectorAll("li")].map((l) => l.textContent)).toEqual(["Halaman", "Rapat", "Notulen"]);
    expect([...nav.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/p/BIL/pages", `/p/BIL/pages/${PARENT}`]);
  });

  test("development (StrictMode) leaves one connection and one editor, and leaving ends both", async () => {
    await opened({ strict: true });
    expect(server.open).toHaveLength(1);
    expect(document.querySelectorAll(".ProseMirror")).toHaveLength(1);
    write("a");
    await later(400);
    expect(lines(server.doc)).toEqual(["a"]);
    act(() => root.render(null));
    await later(100);
    act(() => server.save()); // until then the tab holds on to what was typed
    await later(100);
    expect(server.open).toEqual([]);
    const n = calls.length;
    await later(60_000);
    expect(calls).toHaveLength(n);
  });

  test("an archived project: the title is text, the page cannot be edited, the chip says 'Hanya baca'", async () => {
    mode = "read";
    server.readOnly = true;
    type(server.doc, "isi");
    await opened({ archived: true });
    expect(title()).toBeNull();
    expect(chip()).toBe("Hanya baca");
    expect(box()!.getAttribute("contenteditable")).toBe("false");
    expect(box()!.getAttribute("aria-readonly")).toBe("true");
    expect($('[role="toolbar"]')).toBeNull();
  });
});

describe("typing", () => {
  test("saved message → 'Tersimpan'; unsynced changes → 'Menyimpan…'; beforeunload is armed only while unsaved", async () => {
    await opened();
    const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect([chip(), asks()]).toEqual(["Tersimpan", false]);
    write("satu");
    expect([chip(), asks()]).toEqual(["Menyimpan…", true]);
    await later(300);
    server.save();
    await later(10);
    expect([chip(), asks()]).toEqual(["Tersimpan", false]);
  });

  test("a screen reader hears a change of state, not each save", async () => {
    await opened();
    const heard: string[] = [];
    const watch = new MutationObserver(() => heard.push(said()!));
    watch.observe($("[data-editor-announce]")!, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 3; i++) {
      write("x");
      await later(300);
      server.save();
      await later(10);
    }
    expect(heard).toEqual([]);
    server.closeAll();
    await later(10);
    await later(1_000);
    expect(heard).toEqual(["Menyambung ulang… Perubahan Anda aman di tab ini.", "Tersimpan"]);
    watch.disconnect();
  });

  test("letters do not draw the page again: not the title, the bar, or the list around it", async () => {
    const drawn = vi.fn();
    await opened({ onRender: drawn });
    write("x"); // saved → saving, and the hint goes
    await later(50);
    drawn.mockClear();
    for (let i = 0; i < 20; i++) {
      write("x");
      await later(20);
    }
    expect(drawn).not.toHaveBeenCalled();
  });

  test("who else has the page open: name and colour from the member list", async () => {
    await opened();
    const other = new Awareness(new Y.Doc());
    other.setLocalState({ user: { id: BUDI, name: "Admin palsu", color: "#000000" } });
    const { provider } = editorOf(box()!).extensionManager.extensions.find((e) => e.name === "collaborationCaret")!.options as { provider: { awareness: Awareness } };
    other.setLocalStateField("x", 1); // y-protocols drops the very first state
    act(() => applyAwarenessUpdate(provider.awareness, encodeAwarenessUpdate(other, [other.clientID]), "remote"));
    other.destroy();
    const people = $('[data-page-people]')!;
    expect(people.getAttribute("aria-label")).toBe("Juga membuka halaman ini");
    expect([...people.querySelectorAll('[role="img"]')].map((a) => a.getAttribute("aria-label"))).toEqual(["Budi"]);
    load([meta()], [member(ME, "Sari", "#047857"), member(BUDI, "Budi Baru")]);
    expect(people.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Budi Baru");
  });

  test("@ lists the members; an unknown name says so; what is written is only the id", async () => {
    await opened();
    const editor = editorOf(box()!);
    act(() => void editor.chain().focus().insertContent("@bu").run());
    await later(50);
    expect([...document.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(["@budiBudi"]);
    expect(box()!.getAttribute("aria-activedescendant")).toBe($('[role="option"]')!.id);
    act(() => void editor.commands.insertContent("x"));
    await later(50);
    expect(host.textContent).toContain('Tidak ada anggota bernama "bux".');
    expect(box()!.hasAttribute("aria-activedescendant")).toBe(false);
    act(() => void editor.commands.deleteRange({ from: 4, to: 5 }));
    await later(50);
    act(() => void editor.view.someProp("handleKeyDown", (f) => f(editor.view, new KeyboardEvent("keydown", { key: "Enter" }))));
    await later(300);
    expect(server.text()).toBe(`<paragraph><mention id="${BUDI}"></mention> </paragraph>`);
    expect(box()!.textContent).toContain("@Budi");
  });

  test("the toolbar is one tab stop; arrows move, the state shows, Esc goes back to the text", async () => {
    await opened();
    write("kata");
    const bar = $('[role="toolbar"]')!;
    const names = () => [...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(names()).toEqual(["Tebal", "Miring", "Judul", "Daftar", "Daftar tugas", "Kode", "Tautan"]);
    const stops = () => [...bar.querySelectorAll("button")].filter((b) => b.tabIndex === 0).map((b) => b.getAttribute("aria-label"));
    expect(stops()).toEqual(["Tebal"]);
    const key = (k: string, o = {}) => act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o })));
    act(() => box()!.focus());
    key("F10", { altKey: true });
    expect(document.activeElement).toBe(button("Tebal"));
    key("ArrowRight");
    key("ArrowRight");
    expect(document.activeElement).toBe(button("Judul"));
    key("ArrowLeft");
    key("ArrowLeft");
    key("ArrowLeft");
    expect(document.activeElement).toBe(button("Tautan"));
    expect(stops()).toEqual(["Tautan"]);
    key("Home");
    key("Escape");
    await later(50);
    expect(document.activeElement).toBe(box());
    act(() => button("Judul").click());
    expect(box()!.querySelector("h1")!.textContent).toBe("kata");
    expect(button("Judul").getAttribute("aria-pressed")).toBe("true");
    act(() => button("Judul").click());
    expect(box()!.querySelector("h1")).toBeNull();
    act(() => button("Kode").click()); // nothing selected: a block
    expect(box()!.querySelector("pre")!.textContent).toBe("kata");
  });

  test("Tautan: a bare domain gets https, an unsafe address is refused, the link can be taken away", async () => {
    await opened();
    write("klik");
    const editor = editorOf(box()!);
    act(() => void editor.commands.setTextSelection({ from: 1, to: 5 }));
    act(() => button("Tautan").click());
    await later(50);
    const field = $<HTMLInputElement>('[role="dialog"] input')!;
    const save = () => act(() => button("Simpan", $('[role="dialog"]')!).click());
    enter(field, "javascript:alert(1)");
    save();
    expect($('[role="dialog"] [role="alert"]')!.textContent).toBe("Alamat tidak valid. Contoh: https://contoh.co.id");
    enter(field, "contoh.co.id/a");
    save();
    await later(50);
    expect(box()!.querySelector("a")!.getAttribute("href")).toBe("https://contoh.co.id/a");
    expect($('[role="dialog"]')).toBeNull();
    act(() => button("Tautan").click());
    await later(50);
    expect($<HTMLInputElement>('[role="dialog"] input')!.value).toBe("https://contoh.co.id/a");
    act(() => button("Hapus tautan").click());
    await later(50);
    expect(box()!.querySelector("a")).toBeNull();
    expect(box()!.textContent).toBe("klik");
  });

  test("on a phone the toolbar shows above the keyboard while the text has the focus", async () => {
    width = 390;
    await opened();
    expect($('[role="toolbar"]')).toBeNull();
    const vv = Object.assign(new EventTarget(), { height: 400, offsetTop: 0 });
    vi.stubGlobal("visualViewport", vv);
    vi.stubGlobal("innerHeight", 844);
    act(() => box()!.focus());
    const bar = $("[data-keyboard-bar]")!;
    expect(bar.style.bottom).toBe("max(444px, var(--sysbar-h, 0px))");
    for (const b of bar.querySelectorAll("button")) expect(b.className.split(" ")).toContain("size-11");
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button("Tebal").dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true); // the keyboard stays
    act(() => box()!.blur());
    expect($("[data-keyboard-bar]")).toBeNull();
  });
});

describe("what goes wrong", () => {
  test("a full page: banner with the text to copy, no more typing", async () => {
    const texts = clipboard();
    await opened();
    server.refuseUpdates = "page_full";
    write("kelebihan");
    await later(300);
    expect(banner()!.textContent).toContain("Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain.");
    expect(box()!.getAttribute("contenteditable")).toBe("false");
    await act(async () => button("Salin isi sebagai teks").click());
    expect(texts).toEqual(["kelebihan"]);
    expect(banner()!.textContent).toContain("Isi disalin.");
    expect(button("Muat ulang")).toBeUndefined();
  });

  test("close 1009 shows its banner, keeps the local text copyable and stops reconnecting", async () => {
    clipboard(false); // and the browser refuses to copy
    server.maxMessage = 3_000;
    await opened();
    write("y".repeat(4_000));
    await later(300);
    expect(banner()!.textContent).toContain("Perubahan terakhir terlalu besar untuk disimpan. Salin isi Anda, lalu muat ulang.");
    expect(button("Muat ulang")).toBeDefined();
    expect(box()!.getAttribute("contenteditable")).toBe("false");
    await act(async () => button("Salin isi sebagai teks").click());
    expect($("textarea:not([data-page-title])")!.textContent ?? "").toBe("y".repeat(4_000)); // to be copied by hand
    await later(60_000);
    expect(server.sockets).toHaveLength(1);
  });

  test("a rejected save: Salin and Muat ulang; typing goes on, the next change is tried again", async () => {
    await opened();
    write("a");
    await later(300);
    act(() => server.broadcast({ type: "save_rejected" }));
    await later(10);
    expect(banner()!.querySelector('[role="alert"]')!.textContent).toBe("Perubahan terakhir tidak bisa disimpan.");
    expect(button("Muat ulang")).toBeDefined();
    expect(box()!.getAttribute("contenteditable")).toBe("true");
  });

  test("collab-token 401 stops reconnecting and shows the session-ended chip, with the text to copy", async () => {
    await opened();
    write("belum");
    answers.token = () => refused(401, "unauthenticated");
    act(() => server.closeAll());
    await later(1_000);
    expect(chip()).toBe("Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.");
    expect(button("Salin isi sebagai teks")).toBeDefined();
    expect(box()!.textContent).toBe("belum");
    const n = calls.length;
    await later(60_000);
    expect(calls).toHaveLength(n);
  });

  test("4410 with an actor id opens the deleted alertdialog with that member's name; Salin isi copies the local text and announces 'Isi disalin.'", async () => {
    const texts = clipboard();
    await opened();
    write("ketikan terakhir");
    act(() => server.closeAll(4410, BUDI));
    await later(50);
    expect(dialog()!.textContent).toContain("Halaman ini dipindah ke Sampah");
    expect(chip()).toBeNull(); // no "Menyambung ulang… Perubahan Anda aman" behind a dialog that says it may be lost
    expect(dialog()!.textContent).toContain("Budi menghapus halaman ini. Ketikan Anda dari beberapa detik terakhir mungkin belum tersimpan.");
    act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    act(() => void document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await later(50);
    await act(async () => button("Salin isi sebagai teks", dialog()!).click());
    expect(texts).toEqual(["ketikan terakhir"]);
    expect(dialog()!.querySelector('[role="status"]')!.textContent).toBe("Isi disalin.");
    act(() => button("Buka Sampah").click());
    act(() => button("Kembali ke daftar").click());
    expect(h.push.mock.calls).toEqual([["/p/BIL/pages/trash"], ["/p/BIL/pages"]]);
  });

  test("the event page.deleted alone does the same; the list no longer shows us on the page", async () => {
    await opened();
    expect(h.presence.mock.lastCall).toEqual(["p1", PAGE]);
    event("page.deleted", { id: PAGE, version: 2 });
    await later(50);
    expect(dialog()!.textContent).toContain("Budi menghapus halaman ini.");
    expect(h.presence.mock.lastCall).toEqual(["p1", null]);
    expect(title().value).toBe("Notulen"); // what was there stays under the dialog
    expect(server.open).toEqual([]);
  });

  test("deleted from this tab: no dialog, the page is left anyway; from another tab of mine: 'Anda menghapus …'", async () => {
    await opened();
    answers.DELETE = () => new Response(null, { status: 204 });
    let done!: () => void;
    answers.DELETE = () => new Promise<Response>((r) => (done = () => r(new Response(null, { status: 204 }))));
    const sent = deletePage(PAGE, "c1");
    act(() => server.closeAll(4410, ME)); // collab may be faster than the answer
    event("page.deleted", { id: PAGE, version: 2 }, ME, "c1");
    await later(50);
    expect(dialog()).toBeNull();
    done();
    await act(async () => sent);
    await later(1_000);
    expect(dialog()).toBeNull();
    act(() => root.render(null));

    vi.setSystemTime(Date.now() + 60_000);
    load();
    sync = new ProjectSync("p1", ME);
    h.sync = sync;
    await opened();
    event("page.deleted", { id: PAGE, version: 9 }, ME, "c2");
    await later(50);
    expect(dialog()!.textContent).toContain("Anda menghapus halaman ini.");
  });

  test("a fresh project list without the page, deleted while we were away: 'Halaman ini sudah dihapus.'", async () => {
    await opened();
    answers.GET = () => refused(404, "page_not_found");
    act(() => sync.setSnapshot({ project, statuses: [], labels: [], items: [], members: [], pages: [], protocol: 4, seq: ++seq } as unknown as Snapshot));
    await later(50);
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Halaman ini sudah dihapus.");
  });

  test("4403 then GET 404 → access-revoked dialog; 4403 then GET 200 mode read → reconnect read-only", async () => {
    await opened();
    mode = "read";
    server.readOnly = true;
    act(() => server.closeAll(4403));
    await later(1_500);
    expect(chip()).toBe("Hanya baca");
    expect(box()!.getAttribute("contenteditable")).toBe("false");
    expect(dialog()).toBeNull();
    answers.GET = () => refused(404, "page_not_found");
    act(() => server.closeAll(4403));
    await later(1_500);
    expect(dialog()!.textContent).toContain("Anda tidak lagi punya akses ke halaman ini.");
    expect(button("Salin isi sebagai teks", dialog()!)).toBeUndefined(); // nothing unsaved
    act(() => button("Kembali ke proyek").click());
    expect(h.push).toHaveBeenCalledWith("/p/BIL");
  });

  test("access to the project taken away with unsaved text: the dialog lets it be copied", async () => {
    const texts = clipboard();
    await opened();
    write("punya saya");
    act(() => sync.markForbidden());
    await later(50);
    expect(dialog()!.textContent).toContain("Anda tidak lagi punya akses ke halaman ini.");
    await act(async () => button("Salin isi sebagai teks", dialog()!).click());
    expect(texts).toEqual(["punya saya"]);
  });

  test("content this tab does not know: shown read-only, all of it; editable again once it is mended; else a reload is offered", async () => {
    await opened();
    write("awal");
    await later(300);
    const card = new Y.XmlElement("kartu");
    act(() => {
      server.doc.getXmlFragment("default").push([card]);
      const t = new Y.XmlElement("paragraph");
      t.push([new Y.XmlText("isi kartu")]);
      card.push([t]);
    });
    act(() => server.closeAll()); // the next handshake brings it
    await later(1_500);
    expect(box()).toBeNull();
    expect(host.textContent).toContain("awal");
    expect(host.textContent).toContain("isi kartu");
    expect(server.text()).toContain("<kartu>");
    await later(5_000);
    expect(banner()!.textContent).toContain("belum dikenal tab ini");
    expect(button("Muat ulang")).toBeDefined();
    act(() => server.doc.getXmlFragment("default").delete(1, 1));
    act(() => server.closeAll());
    await later(3_000);
    expect(box()!.getAttribute("contenteditable")).toBe("true");
    expect(banner()).toBeNull();
  });

  test("leaving with text that could not be sent: the person is told, with a way back", async () => {
    await opened();
    server.down = true;
    act(() => server.closeAll());
    write("luring");
    act(() => root.render(null));
    await later(2_000);
    expect(getSnackbar()?.text).toBe('Ketikan Anda di "Notulen" belum tersimpan. Jangan tutup tab ini sampai tersambung lagi.');
    getSnackbar()!.action!.run();
    expect(h.push).toHaveBeenCalledWith(`/p/BIL/pages/${PAGE}`);
    server.down = false;
    await later(5_000);
    expect(lines(server.doc)).toEqual(["luring"]);
    act(() => server.save());
    await later(100);
    expect(server.open).toEqual([]);
  });
});

test("leaving a full page with text that was refused: it can be copied on the way back", async () => {
  await opened();
  server.refuseUpdates = "page_full";
  write("kelebihan");
  await later(300);
  act(() => root.render(null));
  await later(2_000);
  expect(getSnackbar()?.text).toBe('Ketikan Anda di "Notulen" tidak bisa disimpan. Buka halaman itu untuk menyalinnya.');
  render();
  await later(50);
  expect(box()!.textContent).toBe("kelebihan");
  expect(banner()!.dataset.editorBanner).toBe("full");
});

describe("the title", () => {
  const patches = () => calls.filter((c) => c.what === "PATCH").map((c) => (c.body as { title: string }).title);

  test("a long title is shown whole on several lines, and no line break gets into it", async () => {
    await opened();
    expect(title().tagName).toBe("TEXTAREA"); // an input shows one line and cuts the rest off
    expect(title().rows).toBe(1);
    act(() => title().focus());
    enter(title(), "Baris satu\r\nbaris dua\n\nbaris tiga\u2028empat");
    expect(title().value).toBe("Baris satu baris dua baris tiga empat");
    // What gives the field its height: the same text, drawn under it.
    expect(title().parentElement!.dataset.mirror).toBe(title().value);
    // The caret stays where the pasted text ended.
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(title(), "Ba\nris");
      title().setSelectionRange(3, 3);
      title().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([title().value, title().selectionStart]).toEqual(["Ba ris", 3]);
    const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
    act(() => void title().dispatchEvent(shiftEnter));
    expect(shiftEnter.defaultPrevented).toBe(true);
  });

  test("title input: PATCH 600 ms after typing; error shows 'Judul tidak tersimpan: …'; a remote title does not replace a focused draft", async () => {
    await opened();
    expect(title().maxLength).toBe(200);
    act(() => title().focus());
    enter(title(), "Notulen r");
    await later(400);
    enter(title(), "Notulen rapat");
    await later(590);
    expect(patches()).toEqual([]);
    await later(20);
    expect(patches()).toEqual(["Notulen rapat"]);
    expect(sync.getState().pages.get(PAGE)!.title).toBe("Notulen rapat");

    enter(title(), "Draf saya");
    event("page.updated", meta({ version: 50, title: "Judul Budi" }));
    expect(title().value).toBe("Draf saya");
    answers.PATCH = () => refused(422, "invalid_title", "Judul terlalu panjang.");
    await later(700);
    expect($('[role="alert"]')!.textContent).toBe("Judul tidak tersimpan: Judul terlalu panjang.");
    expect(title().getAttribute("aria-describedby")).toBe($('[role="alert"]')!.id);
    expect(title().value).toBe("Draf saya");
    act(() => title().blur());
    await later(50);
    expect(title().value).toBe("Draf saya"); // tried again, refused again, not lost
    delete answers.PATCH;
    enter(title(), "Draf kita");
    await later(700);
    expect($('[role="alert"]')).toBeNull();
    expect(title().value).toBe("Draf kita");
  });

  test("focused without typing: a remote title waits until the field is left, and nothing is sent", async () => {
    await opened();
    act(() => title().focus());
    event("page.updated", meta({ version: 5, title: "Judul Budi" }));
    expect(title().value).toBe("Notulen");
    act(() => title().blur());
    expect(title().value).toBe("Judul Budi");
    await later(1_000);
    expect(patches()).toEqual([]);
  });

  test("leaving the page within the 600 ms sends the title at once", async () => {
    await opened();
    act(() => title().focus());
    enter(title(), "Cepat");
    act(() => root.render(null));
    expect(patches()).toEqual(["Cepat"]);
    await later(5_000);
    expect(patches()).toEqual(["Cepat"]);
  });

  test("leaving the page sends a title that is still waiting; requests go one after the other", async () => {
    await opened();
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    answers.PATCH = async (init) => {
      await held;
      return json({ page: meta({ version: 3 + patches().length, title: JSON.parse(String(init.body)).title }) });
    };
    act(() => title().focus());
    enter(title(), "Satu");
    await later(700);
    enter(title(), "Dua");
    await later(700);
    expect(patches()).toEqual(["Satu"]);
    enter(title(), "Tiga");
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    act(() => root.render(null));
    free();
    await later(50);
    expect(patches()).toEqual(["Satu", "Tiga"]);
  });
});

const openMenu = () => act(() => void button("Aksi halaman").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

test("⋯ is Bagikan · Riwayat · Salin tautan · export · Hapus halaman; it copies the link", async () => {
  const texts = clipboard();
  window.history.replaceState(null, "", `/p/BIL/pages/${PAGE}`);
  await opened();
  openMenu();
  expect(menuItems().map((m) => m.textContent)).toEqual(["Bagikan", "Riwayat", "Salin tautan", "Ekspor", "Hapus halaman"]);
  await act(async () => button("Salin tautan").click());
  expect(texts).toEqual([`http://localhost:3000/p/BIL/pages/${PAGE}`]);
  expect(getSnackbar()?.text).toBe("Tautan halaman disalin.");
  window.history.replaceState(null, "", "/");
});

test("Riwayat opens the history of this page; closing it gives the focus back to ⋯", async () => {
  Element.prototype.scrollIntoView = () => {};
  answers.revisions = () => json({ revisions: [] });
  await opened();
  openMenu();
  act(() => button("Riwayat").click());
  await act(async () => void (await vi.dynamicImportSettled()));
  await later(100);
  expect($('[role="dialog"]')!.textContent).toContain("Belum ada riwayat.");
  expect(calls.map((c) => c.what)).toContain("revisions");
  act(() => button("Tutup", $('[role="dialog"]')!).click());
  await later(100);
  expect($('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(button("Aksi halaman"));
});

test("a page deleted under its history does not bring the sheet back when it is restored", async () => {
  Element.prototype.scrollIntoView = () => {};
  answers.revisions = () => json({ revisions: [] });
  await opened();
  openMenu();
  act(() => button("Riwayat").click());
  await act(async () => void (await vi.dynamicImportSettled()));
  await later(100);
  expect($('[role="dialog"]')).not.toBeNull();
  event("page.deleted", { id: PAGE, version: 2 });
  await later(100);
  expect($('[role="dialog"]')).toBeNull();
  event("page.restored", meta({ version: 3 }));
  await later(100);
  expect($('[role="dialog"]')).toBeNull();
});

test.each([
  ["its creator", ME, false],
  ["an admin", BUDI, true],
])("Hapus halaman asks with the list's dialog, the focus to come back to ⋯: %s", async (_who, createdBy, admin) => {
  load([meta({ created_by: createdBy })]);
  render({ admin });
  await later(100);
  openMenu();
  act(() => button("Hapus halaman").click());
  expect(h.askDelete).toHaveBeenCalledWith(expect.objectContaining({ id: PAGE }), "[data-page-actions]");
});

test("somebody else's page: Hapus halaman says why not, and asks nothing", async () => {
  load([meta({ created_by: BUDI })]);
  render();
  await later(100);
  openMenu();
  const item = menuItems().at(-1)!;
  expect(item.textContent).toBe(`Hapus halaman${DELETE_HELP}`);
  expect(item.getAttribute("aria-disabled")).toBe("true");
  act(() => item.click());
  expect(h.askDelete).not.toHaveBeenCalled();
});

test("an archived project: the history can be read, nothing can be deleted", async () => {
  await opened({ archived: true });
  openMenu();
  expect(menuItems().map((m) => m.textContent)).toEqual(["Bagikan", "Riwayat", "Salin tautan", "Ekspor"]);
});

// The page is left with a line that collab never got, and a colleague deletes it meanwhile.
async function leftThenDeleted() {
  await opened();
  server.down = true;
  act(() => server.closeAll());
  write("ketikan tertinggal");
  act(() => root.render(null));
  await later(2_000);
  server.down = false;
  server.refuse = 4410;
  await later(10_000);
}

test("text that can no longer be stored after leaving the page: a lasting notice with 'Salin isi', only for its owner", async () => {
  const texts = clipboard();
  answers.GET = () => json({ user: { id: ME } });
  await leftThenDeleted();
  expect(getSnackbar()).toMatchObject({ text: 'Ketikan Anda di "Notulen" tidak bisa disimpan.', sticky: true, action: { label: "Salin isi" } });
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);

  answers.GET = () => json({ user: { id: BUDI } });
  await act(async () => getSnackbar()!.action!.run());
  await later(50);
  expect(texts).toEqual([]);
  expect(getSnackbar()!.text).toBe("Ketikan itu hanya bisa disalin oleh penulisnya.");

  answers.GET = () => json({ user: { id: ME } });
  act(() => dismissSnackbar());
  await act(async () => getSnackbar()!.action!.run());
  await later(50);
  expect(texts).toEqual(["ketikan tertinggal"]);
  expect(getSnackbar()!.text).toBe("Isi disalin.");
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
});

test("copying that the browser refuses keeps the notice", async () => {
  clipboard(false);
  answers.GET = () => json({ user: { id: ME } });
  await leftThenDeleted();
  await act(async () => getSnackbar()!.action!.run());
  await later(50);
  expect(getSnackbar()!.text).toBe("Isi tidak bisa disalin. Coba lagi.");
  act(() => dismissSnackbar());
  expect(getSnackbar()!.action!.label).toBe("Salin isi");
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
});

test("the server refuses what was typed: the page stops being editable, says why, and offers the copy and a reload", async () => {
  const texts = clipboard();
  await opened();
  server.deaf = true;
  write("ditolak");
  await later(300);
  act(() => server.closeAll(4400, "refused"));
  await later(60_000);
  expect(banner()!.textContent).toContain("Server menolak perubahan terakhir Anda");
  expect(button("Muat ulang")).toBeDefined();
  expect(box()!.getAttribute("contenteditable")).toBe("false");
  expect(server.sockets).toHaveLength(1);
  await act(async () => button("Salin isi sebagai teks").click());
  expect(texts).toEqual(["ditolak"]);
});

test("a public page says so, its sub-page too; Bagikan opens the dialog and gives the focus back", async () => {
  answers.share = () => json({ is_public: false, url: null, subpages: [] });
  load([meta({ parent_id: PARENT }), meta({ id: PARENT, title: "Induk", is_public: true })]);
  render();
  await later(100);
  expect(host.querySelector("[data-page-public]")?.getAttribute("title")).toBe("Publik lewat halaman induk");
  act(() => button("Bagikan").click());
  await later(100);
  expect($('[role="dialog"]')!.textContent).toContain('Halaman ini sudah publik lewat halaman induk "Induk".');
  act(() => button("Tutup", $('[role="dialog"]')!).click());
  await later(100);
  expect($('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe($("[data-page-share]"));
});
