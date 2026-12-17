import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { _resetDescriptionCacheForTests, getCachedDescription, setCachedDescription } from "@/lib/descriptionCache";
import { discardDraft, loadDraft, saveDraft } from "@/lib/descriptionDraft";
import { _resetProtocolForTests, setServerProtocol, PROTOCOL_VERSION } from "@/lib/protocol";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, ItemFull, Snapshot } from "@/lib/types";
import { DescriptionEditor, docHasContent } from "./Editor";
import { loadItemDetail, useItemDescription } from "./useItemDescription";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const RELOAD_NOTE = "Muat ulang halaman untuk menyunting deskripsi.";
const doc = (t: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1", project_id: "p1", number: 1, key: "BIL-1", type: "task", title: "T", has_description: false, description_rev: 0,
    status_id: "s1", priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
    requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const full = (it: Item, d: unknown): ItemFull => ({ ...it, has_description: d !== null, description: d });

function syncWith(it: Item) {
  const s = new ProjectSync("p1", "u-me");
  const snap: Snapshot = {
    project: { id: "p1", key: "BIL", name: "B", emoji: "", is_private: false, created_at: "2026-12-10T00:00:00Z" },
    statuses: [], labels: [], members: [], items: [it], seq: 1,
  };
  s.setSnapshot(snap);
  return s;
}

function Harness({ it, sync }: { it: Item; sync: ProjectSync }) {
  const description = useItemDescription(it);
  return <DescriptionEditor item={it} userId="u-me" description={description} members={[]} sync={sync} remoteName={null} />;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  _resetProtocolForTests();
  _resetDescriptionCacheForTests();
  vi.useRealTimers();
  sessionStorage.clear();
});

const textbox = () => host.querySelector<HTMLElement>('[role="textbox"][aria-label="Deskripsi"]');
const busy = () => host.querySelector('[aria-busy="true"]');
const simpan = () => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Simpan");
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

function render(it: Item, sync = syncWith(it)) {
  act(() => root.render(<Harness it={it} sync={sync} />));
  return sync;
}

describe("DescriptionEditor", () => {
  test("has_description false: empty editor at once, no skeleton, no fetch", async () => {
    render(item({ has_description: false, description_rev: 0 }));
    await flush();
    expect(textbox()).not.toBeNull();
    expect(textbox()!.textContent).toBe("");
    expect(busy()).toBeNull();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  test("skeleton appears only after 150 ms, with aria-busy", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const it = item({ has_description: true, description_rev: 2 });
    const res = deferred<unknown>();
    mocks.apiFetch.mockReturnValue(res.promise);
    render(it);
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/items/i1");
    expect(busy()).toBeNull();
    expect(textbox()).toBeNull();
    act(() => vi.advanceTimersByTime(149));
    expect(busy()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    const sk = busy();
    expect(sk).not.toBeNull();
    expect(sk!.querySelectorAll("[data-skeleton-line]")).toHaveLength(3);

    await act(async () => {
      res.resolve({ item: full(it, doc("Isi lama")), comments: [], activity: [] });
      await res.promise;
    });
    expect(busy()).toBeNull();
    expect(textbox()!.textContent).toContain("Isi lama");
    expect(getCachedDescription("i1", 2)).toEqual(doc("Isi lama"));
  });

  test("a cached (item, rev) opens without a fetch", async () => {
    setCachedDescription("i1", 5, doc("Dari cache"));
    render(item({ has_description: true, description_rev: 5 }));
    await flush();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(textbox()!.textContent).toContain("Dari cache");
  });

  test("a failed load shows the error with Coba lagi, which fetches again", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "Terjadi kesalahan"));
    const it = item({ has_description: true, description_rev: 1 });
    render(it);
    await flush();
    expect(host.textContent).toContain("Gagal memuat deskripsi");
    mocks.apiFetch.mockResolvedValueOnce({ item: full(it, doc("Kedua")), comments: [], activity: [] });
    const retry = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Coba lagi")!;
    await act(async () => retry.click());
    await flush();
    expect(textbox()!.textContent).toContain("Kedua");
  });

  test("outdated app: editor is read-only with 'Muat ulang halaman untuk menyunting deskripsi.'", async () => {
    setServerProtocol(PROTOCOL_VERSION + 1);
    render(item());
    await flush();
    expect(textbox()!.getAttribute("contenteditable")).toBe("false");
    expect(host.textContent).toContain(RELOAD_NOTE);
    expect(simpan()!.disabled).toBe(true);
  });

  test("emptying the description sends null with expected_description_rev; reload_required writes nothing locally", async () => {
    setCachedDescription("i1", 3, doc("Isi"));
    const it = item({ has_description: true, description_rev: 3 });
    const sync = render(it);
    await flush();
    const ed = (textbox() as unknown as { editor: { commands: { clearContent: (emit?: boolean) => boolean } } }).editor;
    await act(async () => void ed.commands.clearContent(true));
    expect(simpan()!.disabled).toBe(false);
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "reload_required", "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi."));
    await act(async () => simpan()!.click());
    await flush();
    const [, init] = mocks.apiFetch.mock.calls[0];
    // The "save empty" shape always carries the rev: never the old bundle's bare {"description": null}.
    expect(init.json).toEqual({ description: null, expected_description_rev: 3 });
    expect(host.textContent).toContain(RELOAD_NOTE);
    expect(sync.getState().items.get("i1")).toEqual(it);
    expect(getCachedDescription("i1", 3)).toEqual(doc("Isi"));
  });

  test("a reload_required answer locks the editor with the same note", async () => {
    render(item());
    await flush();
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "reload_required", "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi."));
    await act(async () => {
      textbox()!.focus();
    });
    // Type through the editor's own API: jsdom has no input events for contenteditable.
    const ed = (textbox() as unknown as { editor?: { commands: { insertContent: (t: string) => boolean } } }).editor;
    expect(ed).toBeDefined();
    await act(async () => void ed!.commands.insertContent("Teks baru"));
    expect(simpan()!.disabled).toBe(false);
    await act(async () => simpan()!.click());
    await flush();
    expect(mocks.apiFetch).toHaveBeenLastCalledWith("/api/items/i1", expect.objectContaining({ method: "PATCH", json: expect.objectContaining({ expected_description_rev: 0 }) }));
    expect(textbox()!.getAttribute("contenteditable")).toBe("false");
    expect(host.textContent).toContain(RELOAD_NOTE);
  });

  test("a newer rev in the store reloads a clean editor from the server", async () => {
    setCachedDescription("i1", 1, doc("Versi 1"));
    const it = item({ has_description: true, description_rev: 1 });
    const sync = render(it);
    await flush();
    expect(textbox()!.textContent).toContain("Versi 1");
    const next = { ...it, version: 2, description_rev: 2 };
    mocks.apiFetch.mockResolvedValueOnce({ item: full(next, doc("Versi 2")), comments: [], activity: [] });
    act(() => root.render(<Harness it={next} sync={sync} />));
    await flush();
    await flush();
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(textbox()!.textContent).toContain("Versi 2");
  });
});

describe("DescriptionEditor save and conflicts", () => {
  type Ed = { commands: { insertContent: (t: string) => boolean } };
  const type = async (t: string) => {
    const ed = (textbox() as unknown as { editor: Ed }).editor;
    await act(async () => void ed.commands.insertContent(t));
  };

  test("Simpan sends expected_description_rev; the store keeps the item lean", async () => {
    const it = item({ has_description: true, description_rev: 4 });
    setCachedDescription("i1", 4, doc("Awal"));
    const sync = render(it);
    await flush();
    await type("Tambah ");
    mocks.apiFetch.mockResolvedValueOnce(full({ ...it, version: 2, description_rev: 5 }, doc("Tambah Awal")));
    await act(async () => simpan()!.click());
    await flush();
    const [, init] = mocks.apiFetch.mock.calls[0];
    expect(init.method).toBe("PATCH");
    expect(init.json.expected_description_rev).toBe(4);
    expect(init.json).not.toHaveProperty("expected_version");
    const stored = sync.getState().items.get("i1")!;
    expect(stored.description_rev).toBe(5);
    expect(stored).not.toHaveProperty("description");
    expect(getCachedDescription("i1", 5)).toEqual(doc("Tambah Awal"));
    expect(simpan()!.disabled).toBe(true);
  });

  test("a newer rev over unsaved edits only raises the notice, never fetches or replaces", async () => {
    setCachedDescription("i1", 1, doc("Versi 1"));
    const it = item({ has_description: true, description_rev: 1 });
    const sync = render(it);
    await flush();
    await type("Punya saya ");
    act(() => root.render(<Harness it={{ ...it, version: 2, description_rev: 2 }} sync={sync} />));
    await flush();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Ada perubahan dari orang lain");
    expect(textbox()!.textContent).toContain("Punya saya");
  });

  test("a newer doc that arrived over unsaved edits loads once the edits are undone", async () => {
    setCachedDescription("i1", 1, doc("Versi 1"));
    const it = item({ has_description: true, description_rev: 1 });
    const sync = render(it);
    await flush();
    // Clean: a newer rev refetches. The user starts typing before the response is in.
    const res = deferred<unknown>();
    mocks.apiFetch.mockReturnValueOnce(res.promise);
    const next = { ...it, version: 2, description_rev: 2 };
    act(() => root.render(<Harness it={next} sync={sync} />));
    await flush();
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    await type("Punya saya ");
    await act(async () => {
      res.resolve({ item: full(next, doc("Versi 2")), comments: [], activity: [] });
      await res.promise;
    });
    await flush();
    expect(host.textContent).toContain("Ada perubahan dari orang lain");
    expect(textbox()!.textContent).toContain("Punya saya");
    // Undoing the edits makes the editor clean again: it must not stay behind the doc it already has.
    const ed = (textbox() as unknown as { editor: { commands: { undo: () => boolean } } }).editor;
    await act(async () => void ed.commands.undo());
    await flush();
    expect(textbox()!.textContent).toBe("Versi 2");
    expect(host.textContent).not.toContain("Ada perubahan dari orang lain");
    expect(simpan()!.disabled).toBe(true);
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
  });

  test("409 version_conflict: Muat versi terbaru loads the doc from the 409 body", async () => {
    setCachedDescription("i1", 1, doc("Versi 1"));
    const it = item({ has_description: true, description_rev: 1 });
    render(it);
    await flush();
    await type("Punya saya ");
    const theirs = full({ ...it, version: 3, description_rev: 2 }, doc("Punya mereka"));
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "version_conflict", "Task sudah diubah orang lain.", { item: theirs }));
    await act(async () => simpan()!.click());
    await flush();
    expect(host.textContent).toContain("Deskripsi diubah orang lain.");
    const latest = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Muat versi terbaru")!;
    await act(async () => latest.click());
    expect(textbox()!.textContent).toContain("Punya mereka");
    expect(textbox()!.textContent).not.toContain("Punya saya");
    expect(simpan()!.disabled).toBe(true);
  });
});

describe("loadItemDetail", () => {
  test("concurrent callers share one request, and the response seeds the description cache", async () => {
    const it = item({ has_description: true, description_rev: 3 });
    const res = deferred<unknown>();
    mocks.apiFetch.mockReturnValue(res.promise);
    const a = loadItemDetail("i1");
    const b = loadItemDetail("i1");
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    res.resolve({ item: full(it, doc("x")), comments: [], activity: [] });
    expect(await a).toBe(await b);
    expect(getCachedDescription("i1", 3)).toEqual(doc("x"));
    // Settled: the next call is a new request.
    mocks.apiFetch.mockResolvedValue({ item: full(it, doc("x")), comments: [], activity: [] });
    await loadItemDetail("i1");
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
  });
});

describe("DescriptionEditor drafts", () => {
  type Ed = { commands: { insertContent: (t: string) => boolean } };
  const type = async (t: string) => {
    const ed = (textbox() as unknown as { editor: Ed }).editor;
    await act(async () => void ed.commands.insertContent(t));
  };
  const btn = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
  const PROMPT = "Ada draf deskripsi yang belum disimpan (10 menit lalu).";

  test("a draft that differs from the server shows 'Ada draf deskripsi yang belum disimpan (10 menit lalu).'; Pulihkan restores it and marks dirty", async () => {
    setCachedDescription("i1", 1, doc("Server"));
    saveDraft("i1", "u-me", doc("Draf saya"), 1, Date.now() - 10 * 60_000);
    render(item({ has_description: true, description_rev: 1 }));
    await flush();
    expect(host.textContent).toContain(PROMPT);
    expect(textbox()!.textContent).toBe("Server");
    expect(simpan()!.disabled).toBe(true);
    await act(async () => btn("Pulihkan")!.click());
    expect(textbox()!.textContent).toBe("Draf saya");
    expect(host.textContent).not.toContain("Ada draf deskripsi");
    expect(simpan()!.disabled).toBe(false);
  });

  test("Buang draf removes the draft and the prompt", async () => {
    setCachedDescription("i1", 1, doc("Server"));
    saveDraft("i1", "u-me", doc("Draf saya"), 1);
    render(item({ has_description: true, description_rev: 1 }));
    await flush();
    await act(async () => btn("Buang draf")!.click());
    expect(host.textContent).not.toContain("Ada draf deskripsi");
    expect(loadDraft("i1", "u-me")).toBeNull();
    expect(textbox()!.textContent).toBe("Server");
  });

  test("a draft equal to the server's document shows no prompt and is dropped", async () => {
    setCachedDescription("i1", 1, doc("Sama"));
    saveDraft("i1", "u-me", doc("Sama"), 1);
    render(item({ has_description: true, description_rev: 1 }));
    await flush();
    expect(host.textContent).not.toContain("Ada draf deskripsi");
    expect(loadDraft("i1", "u-me")).toBeNull();
  });

  test("Pulihkan on a draft from an older rev opens the conflict prompt", async () => {
    setCachedDescription("i1", 2, doc("Versi 2"));
    saveDraft("i1", "u-me", doc("Draf lama"), 1);
    render(item({ has_description: true, description_rev: 2 }));
    await flush();
    await act(async () => btn("Pulihkan")!.click());
    expect(textbox()!.textContent).toBe("Draf lama");
    expect(host.textContent).toContain("Deskripsi diubah orang lain.");
    expect(simpan()!.disabled).toBe(true);
    await act(async () => btn("Muat versi terbaru")!.click());
    expect(textbox()!.textContent).toBe("Versi 2");
    expect(loadDraft("i1", "u-me")).toBeNull();
  });

  test("edits are written to the draft after 500 ms, and flushed at once on pagehide and on unmount", async () => {
    setCachedDescription("i1", 4, doc("Awal"));
    render(item({ has_description: true, description_rev: 4 }));
    await flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await type("Satu ");
    expect(loadDraft("i1", "u-me")).toBeNull();
    act(() => void vi.advanceTimersByTime(500));
    expect(loadDraft("i1", "u-me")?.rev).toBe(4);
    expect(JSON.stringify(loadDraft("i1", "u-me")!.doc)).toContain("Satu");
    await type("Dua ");
    expect(JSON.stringify(loadDraft("i1", "u-me")!.doc)).not.toContain("Dua");
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(JSON.stringify(loadDraft("i1", "u-me")!.doc)).toContain("Dua");
    await type("Tiga ");
    act(() => root.render(<div />));
    expect(JSON.stringify(loadDraft("i1", "u-me")!.doc)).toContain("Tiga");
  });

  test("typing creates a draft, and a successful save clears it", async () => {
    const it = item({ has_description: true, description_rev: 4 });
    setCachedDescription("i1", 4, doc("Awal"));
    render(it);
    await flush();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await type("Tambah ");
    act(() => void vi.advanceTimersByTime(500));
    expect(loadDraft("i1", "u-me")).not.toBeNull();
    vi.useRealTimers();
    mocks.apiFetch.mockResolvedValueOnce(full({ ...it, version: 2, description_rev: 5 }, doc("Tambah Awal")));
    await act(async () => simpan()!.click());
    await flush();
    expect(loadDraft("i1", "u-me")).toBeNull();
  });

  test("a draft left by another user is not offered", async () => {
    setCachedDescription("i1", 1, doc("Server"));
    saveDraft("i1", "u-lain", doc("Rahasia A"), 1);
    render(item({ has_description: true, description_rev: 1 }));
    await flush();
    expect(host.textContent).not.toContain("Ada draf deskripsi");
    expect(host.textContent).not.toContain("Rahasia A");
  });

  test("Buang in the panel (discardDraft) keeps the unmount flush from resurrecting the draft", async () => {
    setCachedDescription("i1", 1, doc("Awal"));
    render(item({ has_description: true, description_rev: 1 }));
    await flush();
    await type("Tidak mau ");
    discardDraft("i1", "u-me");
    act(() => root.render(<div />));
    expect(loadDraft("i1", "u-me")).toBeNull();
  });

  test("beforeunload is prevented only while there are unsaved edits", async () => {
    setCachedDescription("i1", 1, doc("Awal"));
    render(item({ has_description: true, description_rev: 1 }));
    await flush();
    const fire = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(fire()).toBe(false);
    await type("x");
    expect(fire()).toBe(true);
  });
});

test("docHasContent: blank paragraphs are no description; text, a mention or a list are", () => {
  expect(docHasContent({ type: "doc", content: [{ type: "paragraph" }, { type: "paragraph", content: [{ type: "text", text: "  " }, { type: "hardBreak" }] }] })).toBe(false);
  expect(docHasContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Halo" }] }] })).toBe(true);
  expect(docHasContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: "u1", label: "Sari" } }] }] })).toBe(true);
  expect(docHasContent({ type: "doc", content: [{ type: "bulletList", content: [] }] })).toBe(true);
});
