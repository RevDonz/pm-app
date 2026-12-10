import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { conflictText, reconcileDescription, saveDescription } from "./description";
import type { Item } from "./types";

const doc = (t: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const item = (version: number, text: string): Item => ({ id: "i1", version, description: doc(text) }) as Item;
const conflict = (current: Item) => new ApiError(409, "version_conflict", "Task sudah diubah orang lain.", { error: { code: "version_conflict" }, item: current });

describe("saveDescription", () => {
  it("sends the doc with expected_version and returns the saved item", async () => {
    const send = vi.fn().mockResolvedValue(item(4, "baru"));
    const r = await saveDescription(send, { doc: doc("baru"), expectedVersion: 3, loadedDoc: doc("lama") });
    expect(send).toHaveBeenCalledWith({ description: doc("baru"), expected_version: 3 });
    expect(r).toEqual({ kind: "saved", item: item(4, "baru") });
  });

  it("returns the server item on a real 409", async () => {
    const send = vi.fn().mockRejectedValue(conflict(item(5, "dari orang lain")));
    const r = await saveDescription(send, { doc: doc("saya"), expectedVersion: 3, loadedDoc: doc("lama") });
    expect(r).toEqual({ kind: "conflict", item: item(5, "dari orang lain") });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries once, silently, when the 409 was caused by another field (description unchanged)", async () => {
    const send = vi.fn().mockRejectedValueOnce(conflict(item(5, "lama"))).mockResolvedValueOnce(item(6, "saya"));
    const r = await saveDescription(send, { doc: doc("saya"), expectedVersion: 3, loadedDoc: doc("lama") });
    expect(send).toHaveBeenNthCalledWith(2, { description: doc("saya"), expected_version: 5 });
    expect(r).toEqual({ kind: "saved", item: item(6, "saya") });
  });

  it("'Timpa' sends again with the current version and never auto-resolves further", async () => {
    const send = vi.fn().mockResolvedValue(item(6, "saya"));
    const r = await saveDescription(send, { doc: doc("saya"), expectedVersion: 5, loadedDoc: null, overwrite: true });
    expect(send).toHaveBeenCalledWith({ description: doc("saya"), expected_version: 5 });
    expect(r.kind).toBe("saved");
  });

  it("reports other errors with the server message", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(422, "invalid_description", "Deskripsi tidak valid"));
    expect(await saveDescription(send, { doc: doc("x"), expectedVersion: 1, loadedDoc: null })).toEqual({ kind: "error", message: "Deskripsi tidak valid" });
  });

  it("does not surface a timeout as a server message", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(0, "timeout", "Server tidak merespons"));
    const r = await saveDescription(send, { doc: doc("x"), expectedVersion: 1, loadedDoc: null });
    expect(r).toEqual({ kind: "error", message: "Server tidak merespons" });
  });

  it("a 409 without an item body is an error, not a crash", async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(409, "version_conflict", "Task sudah diubah orang lain."));
    expect((await saveDescription(send, { doc: doc("x"), expectedVersion: 1, loadedDoc: null })).kind).toBe("error");
  });

  it("an empty document is sent as null", async () => {
    const send = vi.fn().mockResolvedValue(item(2, ""));
    await saveDescription(send, { doc: null, expectedVersion: 1, loadedDoc: doc("a") });
    expect(send).toHaveBeenCalledWith({ description: null, expected_version: 1 });
  });
});

describe("reconcileDescription", () => {
  const loaded = { version: 3, serverDoc: JSON.stringify(doc("a")) };
  it("does nothing while the version is the one the editor loaded", () => {
    expect(reconcileDescription({ ...loaded, dirty: true }, item(3, "a"))).toEqual({ kind: "none" });
  });
  it("only advances the version when another field changed (so Simpan will not 409)", () => {
    expect(reconcileDescription({ ...loaded, dirty: true }, item(4, "a"))).toEqual({ kind: "bump", version: 4 });
    expect(reconcileDescription({ ...loaded, dirty: false }, item(4, "a"))).toEqual({ kind: "bump", version: 4 });
  });
  it("replaces the content on a remote description change when there are no local edits", () => {
    expect(reconcileDescription({ ...loaded, dirty: false }, item(4, "b"))).toEqual({ kind: "replace" });
  });
  it("never clobbers unsaved edits: it only raises the notice", () => {
    expect(reconcileDescription({ ...loaded, dirty: true }, item(4, "b"))).toEqual({ kind: "notice" });
  });
});

describe("conflictText", () => {
  it("names who changed it, falling back to 'orang lain'", () => {
    expect(conflictText("Andi")).toBe("Deskripsi diubah Andi.");
    expect(conflictText(null)).toBe("Deskripsi diubah orang lain.");
  });
});
