import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { conflictText, reconcileDescription, saveDescription } from "./description";
import type { ItemFull } from "./types";

const doc = (t: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const item = (rev: number, text: string | null): ItemFull =>
  ({ id: "i1", version: rev + 10, description_rev: rev, has_description: text !== null, description: text === null ? null : doc(text) }) as ItemFull;
const conflict = (current: ItemFull) =>
  new ApiError(409, "version_conflict", "Task sudah diubah orang lain.", { error: { code: "version_conflict" }, item: current });
const RELOAD = "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi.";

describe("saveDescription", () => {
  it("saveDescription sends expected_description_rev, not expected_version", async () => {
    const send = vi.fn().mockResolvedValue(item(4, "baru"));
    const r = await saveDescription(send, { doc: doc("baru"), expectedRev: 3, loadedDoc: doc("lama") });
    expect(send).toHaveBeenCalledWith({ description: doc("baru"), expected_description_rev: 3 });
    expect(send.mock.calls[0][0]).not.toHaveProperty("expected_version");
    expect(r).toEqual({ kind: "saved", item: item(4, "baru") });
  });

  it("saveDescription: 409 version_conflict returns the full item as conflict", async () => {
    const send = vi.fn().mockRejectedValue(conflict(item(5, "dari orang lain")));
    const r = await saveDescription(send, { doc: doc("saya"), expectedRev: 3, loadedDoc: doc("lama") });
    expect(r).toEqual({ kind: "conflict", item: item(5, "dari orang lain") });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("saveDescription: 409 reload_required returns kind reload_required with the server message", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(409, "reload_required", RELOAD));
    const r = await saveDescription(send, { doc: doc("saya"), expectedRev: 3, loadedDoc: doc("lama") });
    expect(r).toEqual({ kind: "reload_required", message: RELOAD });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries once, silently, when the server description still equals what was loaded", async () => {
    const send = vi.fn().mockRejectedValueOnce(conflict(item(5, "lama"))).mockResolvedValueOnce(item(6, "saya"));
    const r = await saveDescription(send, { doc: doc("saya"), expectedRev: 3, loadedDoc: doc("lama") });
    expect(send).toHaveBeenNthCalledWith(2, { description: doc("saya"), expected_description_rev: 5 });
    expect(r).toEqual({ kind: "saved", item: item(6, "saya") });
  });

  it("'Timpa' sends with the conflict's rev and never auto-resolves further", async () => {
    const send = vi.fn().mockRejectedValue(conflict(item(7, "lagi")));
    const r = await saveDescription(send, { doc: doc("saya"), expectedRev: 5, loadedDoc: null, overwrite: true });
    expect(send).toHaveBeenCalledWith({ description: doc("saya"), expected_description_rev: 5 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.kind).toBe("conflict");
  });

  it("reports other errors with the server message", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(422, "invalid_description", "Deskripsi tidak valid"));
    expect(await saveDescription(send, { doc: doc("x"), expectedRev: 1, loadedDoc: null })).toEqual({ kind: "error", message: "Deskripsi tidak valid" });
  });

  it("does not surface a timeout as a server message", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(0, "timeout", "Server tidak merespons"));
    const r = await saveDescription(send, { doc: doc("x"), expectedRev: 1, loadedDoc: null });
    expect(r).toEqual({ kind: "error", message: "Server tidak merespons" });
  });

  it("a 409 without an item body is an error, not a crash", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(409, "version_conflict", "Task sudah diubah orang lain."));
    expect((await saveDescription(send, { doc: doc("x"), expectedRev: 1, loadedDoc: null })).kind).toBe("error");
  });

  it("an empty document is sent as null", async () => {
    const send = vi.fn().mockResolvedValue(item(2, null));
    await saveDescription(send, { doc: null, expectedRev: 1, loadedDoc: doc("a") });
    expect(send).toHaveBeenCalledWith({ description: null, expected_description_rev: 1 });
  });
});

describe("reconcileDescription", () => {
  it("reconcileDescription: same rev → none; newer rev clean → refetch; newer rev dirty → notice; undefined rev → refetch", () => {
    expect(reconcileDescription({ rev: 3, dirty: true }, { description_rev: 3 })).toEqual({ kind: "none" });
    expect(reconcileDescription({ rev: 3, dirty: false }, { description_rev: 3 })).toEqual({ kind: "none" });
    expect(reconcileDescription({ rev: 3, dirty: false }, { description_rev: 4 })).toEqual({ kind: "refetch" });
    expect(reconcileDescription({ rev: 3, dirty: true }, { description_rev: 4 })).toEqual({ kind: "notice" });
    expect(reconcileDescription({ rev: 3, dirty: false }, { description_rev: undefined })).toEqual({ kind: "refetch" });
    expect(reconcileDescription({ rev: 3, dirty: true }, {})).toEqual({ kind: "refetch" });
  });
  it("an older rev (a late event) changes nothing", () => {
    expect(reconcileDescription({ rev: 5, dirty: false }, { description_rev: 4 })).toEqual({ kind: "none" });
  });
});

describe("conflictText", () => {
  it("names who changed it, falling back to 'orang lain'", () => {
    expect(conflictText("Andi")).toBe("Deskripsi diubah Andi.");
    expect(conflictText(null)).toBe("Deskripsi diubah orang lain.");
  });
});
