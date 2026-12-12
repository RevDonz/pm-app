import { describe, expect, test } from "vitest";
import { afterAccessCheck, authFailureAction, bannerFor, chipFor, closeAction, statelessAction, type CollabInput } from "./collab";

const CONNECTING = "Menyambungkan… Isi ditampilkan hanya baca sampai tersambung.";
const RECONNECTING = "Menyambung ulang… Perubahan Anda aman di tab ini.";
const NOT_CONNECTED = "Belum tersambung. Perubahan Anda belum tersimpan; jangan tutup tab ini.";
const OFFLINE = "Anda sedang offline. Jangan tutup tab ini sampai tersimpan.";
const BUSY = "Server sedang sibuk. Mencoba lagi…";
const COLLAB_OFF = "Mode baca: edit bersama sedang tidak tersedia.";
const SESSION_ENDED = "Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.";

/** Open, synced, everything stored. */
const ok: CollabInput = {
  opened: true, syncedOnce: true, msSinceOpen: 60_000, connected: true, msDisconnected: 0, online: true,
  unsynced: false, lastSavedRev: 7, mode: "write", collabDisabled: false, busy: false, sessionEnded: false,
};
const opening: CollabInput = { ...ok, syncedOnce: false, connected: false, msSinceOpen: 0, lastSavedRev: null };
const dropped: CollabInput = { ...ok, connected: false, msDisconnected: 1_000 };
const text = (i: CollabInput) => chipFor(i)?.text ?? null;

test("chipFor: ≤ 3 s unsynced → skeleton (null); > 3 s → 'Menyambungkan…'; disconnected 31 s → warning text; offline wins; read mode → 'Hanya baca'", () => {
  expect(chipFor({ ...opening, msSinceOpen: 3_000 })).toBeNull();
  expect(chipFor({ ...opening, msSinceOpen: 3_001 })).toEqual({ kind: "connecting", text: CONNECTING, tone: "muted" });
  expect(chipFor({ ...dropped, msDisconnected: 30_000 })).toEqual({ kind: "reconnecting", text: RECONNECTING, tone: "muted" });
  expect(chipFor({ ...dropped, msDisconnected: 31_000 })).toEqual({ kind: "disconnected", text: NOT_CONNECTED, tone: "warning" });
  expect(text({ ...dropped, msDisconnected: 31_000, online: false })).toBe(OFFLINE);
  expect(text({ ...ok, mode: "read" })).toBe("Hanya baca");
});

test("chipFor: sessionEnded → the session-ended text, warning tone", () => {
  expect(chipFor({ ...ok, sessionEnded: true })).toEqual({ kind: "session-ended", text: SESSION_ENDED, tone: "warning" });
});

describe("chipFor: which state wins", () => {
  test.each<[string, CollabInput, string | null]>([
    ["not opened yet: nothing to say", { ...opening, opened: false, msSinceOpen: 9_000 }, null],
    ["saved", ok, "Tersimpan"],
    ["saved, no `saved` message yet (a page opened and not changed)", { ...ok, lastSavedRev: null }, "Tersimpan"],
    ["a change that is not stored yet", { ...ok, unsynced: true }, "Menyimpan…"],
    ["just dropped, with unsaved text", { ...dropped, unsynced: true }, RECONNECTING],
    ["offline while opening, also in the first 3 s", { ...opening, online: false }, OFFLINE],
    ["offline before the socket notices", { ...ok, online: false, unsynced: true }, OFFLINE],
    ["busy on the first connect, also in the first 3 s", { ...opening, busy: true }, BUSY],
    ["busy while opening for long", { ...opening, busy: true, msSinceOpen: 90_000 }, BUSY],
    ["busy on a reconnect", { ...dropped, busy: true }, BUSY],
    ["busy for more than 30 s after a sync: the unsaved text matters more", { ...dropped, busy: true, msDisconnected: 30_001 }, NOT_CONNECTED],
    ["page_busy while connected: the last change was refused", { ...ok, busy: true, unsynced: true }, BUSY],
    ["offline explains busy", { ...dropped, busy: true, online: false }, OFFLINE],
    ["collab off, at once", { ...opening, collabDisabled: true }, COLLAB_OFF],
    ["collab off and offline: nothing here can be unsaved", { ...opening, collabDisabled: true, online: false }, COLLAB_OFF],
    ["read mode after an archive, reconnecting", { ...dropped, mode: "read" }, "Hanya baca"],
    ["read mode, never synced: editing does not come with the connection", { ...opening, mode: "read", msSinceOpen: 9_000 }, "Hanya baca"],
    ["read mode, first 3 s: still the skeleton", { ...opening, mode: "read" }, null],
    ["read mode and offline: nothing will be stored, so no promise of it", { ...dropped, mode: "read", online: false }, "Hanya baca"],
    ["session ended beats offline", { ...dropped, sessionEnded: true, online: false }, SESSION_ENDED],
    ["session ended beats the skeleton", { ...opening, sessionEnded: true }, SESSION_ENDED],
  ])("%s", (_name, input, want) => {
    expect(text(input)).toBe(want);
  });
});

test("closeAction: 4410 with a reason → deleted + actor; 4403 and 4404 → check-access; 1009 → full; 4503 → busy; 4401/4400/4429 → reconnect", () => {
  const actor = "01937a2c-1b2c-7d3e-8f40-123456789abc";
  expect(closeAction(4410, actor)).toEqual({ kind: "deleted", actorUserId: actor });
  expect(closeAction(4410, "")).toEqual({ kind: "deleted" });
  expect(closeAction(4410, "bukan-uuid")).toEqual({ kind: "deleted" });
  expect(closeAction(4403, "")).toEqual({ kind: "check-access" });
  expect(closeAction(4404, "")).toEqual({ kind: "check-access" });
  expect(closeAction(1009, "")).toEqual({ kind: "full" });
  expect(closeAction(4503, "Server sedang sibuk")).toEqual({ kind: "busy" });
  for (const code of [4401, 4400, 4429, 1000, 1001, 1005, 1006, 1011, 4205, 4408]) expect(closeAction(code, actor)).toEqual({ kind: "reconnect" });
});

test("authFailureAction: a refusal before the sync carries the close code as its reason (P12)", () => {
  expect(authFailureAction("4403")).toEqual({ kind: "check-access" });
  expect(authFailureAction("4404")).toEqual({ kind: "check-access" });
  expect(authFailureAction("4410")).toEqual({ kind: "deleted" });
  expect(authFailureAction("4503")).toEqual({ kind: "busy" });
  for (const reason of ["4401", "4429", "permission-denied", "", "4410x", " 4410"]) expect(authFailureAction(reason)).toEqual({ kind: "reconnect" });
});

test("afterAccessCheck: 4403/4404 never end the page before GET /api/pages/{id} answered 404", () => {
  expect(afterAccessCheck(4403, { status: 404 })).toEqual({ kind: "revoked" });
  expect(afterAccessCheck(4404, { status: 404 })).toEqual({ kind: "gone" });
  // The project was archived: the page is still there, read only.
  expect(afterAccessCheck(4403, { status: 200, mode: "read" })).toEqual({ kind: "reconnect", mode: "read" });
  expect(afterAccessCheck(4404, { status: 200, mode: "write" })).toEqual({ kind: "reconnect", mode: "write" });
  expect(afterAccessCheck(4403, { status: 401 })).toEqual({ kind: "session-ended" });
  // No answer, or a server error, says nothing about access.
  for (const status of [0, 500, 502, 503, 429]) expect(afterAccessCheck(4403, { status })).toEqual({ kind: "retry" });
});

test("an archive while writing ends in read mode, not in a dialog", () => {
  expect(closeAction(4403, "").kind).toBe("check-access");
  const next = afterAccessCheck(4403, { status: 200, mode: "read" });
  expect(next).toEqual({ kind: "reconnect", mode: "read" });
  expect(text({ ...dropped, mode: "read" })).toBe("Hanya baca");
  expect(text({ ...ok, mode: "read" })).toBe("Hanya baca");
});

test("statelessAction: page_busy (retry soon) is not page_full (stop editing)", () => {
  expect(statelessAction('{"type":"saved","content_rev":12}')).toEqual({ kind: "saved", contentRev: 12 });
  expect(statelessAction('{"type":"save_failing"}')).toEqual({ kind: "failing" });
  expect(statelessAction('{"type":"save_rejected"}')).toEqual({ kind: "rejected" });
  expect(statelessAction('{"type":"page_full"}')).toEqual({ kind: "full" });
  expect(statelessAction('{"type":"page_busy"}')).toEqual({ kind: "busy" });
  for (const bad of ["", "{", "null", "7", '"page_full"', "[]", '{"type":"lain"}', '{"type":"saved"}', '{"type":"saved","content_rev":"3"}', '{"type":"saved","content_rev":-1}', '{"type":["page_full"]}']) {
    expect(statelessAction(bad), bad).toBeNull();
  }
});

test("bannerFor: the banner texts and which one shows", () => {
  const none = { failing: false, rejected: false, full: false };
  const failing = { kind: "failing", text: "Halaman ini belum bisa disimpan. Salin isi Anda untuk berjaga-jaga.", tone: "warning" };
  const rejected = { kind: "rejected", text: "Perubahan terakhir tidak bisa disimpan.", tone: "danger" };
  const full = { kind: "full", text: "Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain.", tone: "warning" };
  expect(bannerFor(none)).toBeNull();
  expect(bannerFor({ ...none, failing: true })).toEqual(failing);
  expect(bannerFor({ ...none, rejected: true })).toEqual(rejected);
  expect(bannerFor({ ...none, full: true })).toEqual(full);
  // The cause that the person can act on comes first.
  expect(bannerFor({ failing: true, rejected: true, full: false })).toEqual(rejected);
  expect(bannerFor({ failing: true, rejected: true, full: true })).toEqual(full);
});
