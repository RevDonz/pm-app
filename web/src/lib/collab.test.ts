import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { afterAccessCheck, authFailureAction, bannerFor, chipFor, closeAction, NO_FLAGS, statelessAction, tokenUserId, unsyncedAfter, type CollabInput } from "./collab";

const CONNECTING = "Menyambungkan… Isi ditampilkan hanya baca sampai tersambung.";
const RECONNECTING = "Menyambung ulang… Perubahan Anda aman di tab ini.";
const NOT_CONNECTED = "Belum tersambung. Perubahan Anda belum tersimpan; jangan tutup tab ini.";
const OFFLINE = "Anda sedang offline. Jangan tutup tab ini sampai tersimpan.";
const BUSY = "Server sedang sibuk. Mencoba lagi…";
const COLLAB_OFF = "Mode baca: edit bersama sedang tidak tersedia.";
const SESSION_ENDED = "Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.";

/** Open, synced, everything stored. */
const ok: CollabInput = {
  opened: true, syncedOnce: true, msSinceOpen: 60_000, inSync: true, msOutOfSync: 0, online: true,
  unsynced: false, mode: "write", collabDisabled: false, busy: false, sessionEnded: false, flags: NO_FLAGS,
};
const opening: CollabInput = { ...ok, syncedOnce: false, inSync: false, msSinceOpen: 0 };
const dropped: CollabInput = { ...ok, inSync: false, msOutOfSync: 1_000 };
const text = (i: CollabInput) => chipFor(i)?.text ?? null;

test("chipFor: ≤ 3 s unsynced → skeleton (null); > 3 s → 'Menyambungkan…'; disconnected 31 s → warning text; offline wins; read mode → 'Hanya baca'", () => {
  expect(chipFor({ ...opening, msSinceOpen: 3_000 })).toBeNull();
  expect(chipFor({ ...opening, msSinceOpen: 3_001 })).toEqual({ kind: "connecting", text: CONNECTING, tone: "muted" });
  expect(chipFor({ ...dropped, msOutOfSync: 30_000 })).toEqual({ kind: "reconnecting", text: RECONNECTING, tone: "muted" });
  expect(chipFor({ ...dropped, msOutOfSync: 31_000 })).toEqual({ kind: "disconnected", text: NOT_CONNECTED, tone: "warning" });
  expect(text({ ...dropped, msOutOfSync: 31_000, online: false })).toBe(OFFLINE);
  expect(text({ ...ok, mode: "read" })).toBe("Hanya baca");
});

test("chipFor: sessionEnded → the session-ended text, warning tone", () => {
  expect(chipFor({ ...ok, sessionEnded: true })).toEqual({ kind: "session-ended", text: SESSION_ENDED, tone: "warning" });
});

describe("chipFor: which state wins", () => {
  test.each<[string, CollabInput, string | null]>([
    ["not opened yet: nothing to say", { ...opening, opened: false, msSinceOpen: 9_000 }, null],
    ["saved", ok, "Tersimpan"],
    ["a change that is not stored yet", { ...ok, unsynced: true }, "Menyimpan…"],
    ["just dropped, with unsaved text", { ...dropped, unsynced: true }, RECONNECTING],
    ["offline while opening, also in the first 3 s", { ...opening, online: false }, OFFLINE],
    ["offline before the socket notices", { ...ok, online: false, unsynced: true }, OFFLINE],
    ["busy on the first connect, also in the first 3 s", { ...opening, busy: true }, BUSY],
    ["busy while opening for long", { ...opening, busy: true, msSinceOpen: 90_000 }, BUSY],
    ["busy on a reconnect", { ...dropped, busy: true }, BUSY],
    ["busy for more than 30 s after a sync: the unsaved text matters more", { ...dropped, busy: true, msOutOfSync: 30_001 }, NOT_CONNECTED],
    ["page_busy while connected: the last change was refused", { ...ok, busy: true, unsynced: true }, BUSY],
    ["offline explains busy", { ...dropped, busy: true, online: false }, OFFLINE],
    ["collab off, at once", { ...opening, collabDisabled: true }, COLLAB_OFF],
    ["collab off and offline: nothing here can be unsaved", { ...opening, collabDisabled: true, online: false }, COLLAB_OFF],
    ["read mode after an archive, reconnecting", { ...dropped, mode: "read" }, "Hanya baca"],
    ["read mode, never synced: editing does not come with the connection", { ...opening, mode: "read", msSinceOpen: 9_000 }, "Hanya baca"],
    ["read mode, first 3 s: still the skeleton", { ...opening, mode: "read" }, null],
    ["read mode and offline: nothing will be stored, so no promise of it", { ...dropped, mode: "read", online: false }, "Hanya baca"],
    // The banner says why nothing is saved any more; the chip must not promise it.
    ["full page with unsaved text", { ...ok, flags: { ...NO_FLAGS, full: true }, unsynced: true }, null],
    ["full page, everything stored", { ...ok, flags: { ...NO_FLAGS, full: true } }, "Tersimpan"],
    ["a message too large (1009): no reconnect is coming", { ...dropped, flags: { ...NO_FLAGS, tooLarge: true }, unsynced: true }, null],
    ["the same after 30 s", { ...dropped, flags: { ...NO_FLAGS, tooLarge: true }, unsynced: true, msOutOfSync: 40_000 }, null],
    ["rejected with unsaved text", { ...ok, flags: { ...NO_FLAGS, rejected: true }, unsynced: true }, null],
    ["rejected while offline", { ...dropped, flags: { ...NO_FLAGS, rejected: true }, unsynced: true, online: false }, null],
    ["failing is still being tried", { ...ok, flags: { ...NO_FLAGS, failing: true }, unsynced: true }, "Menyimpan…"],
    ["read mode on a full page", { ...ok, mode: "read", flags: { ...NO_FLAGS, full: true } }, "Hanya baca"],
    ["session ended beats offline", { ...dropped, sessionEnded: true, online: false }, SESSION_ENDED],
    ["session ended beats the skeleton", { ...opening, sessionEnded: true }, SESSION_ENDED],
  ])("%s", (_name, input, want) => {
    expect(text(input)).toBe(want);
  });
});

test("chipFor: tones", () => {
  const tone = (i: CollabInput) => chipFor(i)?.tone;
  expect(tone({ ...ok, online: false })).toBe("muted");
  expect(tone({ ...dropped, busy: true })).toBe("muted");
  expect(tone({ ...ok, mode: "read" })).toBe("muted");
  expect(tone({ ...opening, collabDisabled: true })).toBe("muted");
  expect(tone(ok)).toBe("muted");
});

test("a socket that opens and is refused again and again (4503, 4429) does not restart the 30 s", () => {
  // `inSync` is false until a sync is done, so the hook keeps counting through every open socket.
  expect(text({ ...dropped, msOutOfSync: 30_001, unsynced: true })).toBe(NOT_CONNECTED);
  expect(text({ ...dropped, msOutOfSync: 30_001, busy: true })).toBe(NOT_CONNECTED);
});

test("unsyncedAfter: an edit needs a `saved` message while the provider has nothing left to send", () => {
  expect(unsyncedAfter(false, { type: "edit" })).toBe(true);
  expect(unsyncedAfter(true, { type: "saved", providerUnsynced: 0 })).toBe(false);
  // Typed after the server read the text it saved.
  expect(unsyncedAfter(true, { type: "saved", providerUnsynced: 2 })).toBe(true);
  expect(unsyncedAfter(false, { type: "saved", providerUnsynced: 1 })).toBe(false);
});

test("closeAction: 4410 with a reason → deleted + actor; 4403 and 4404 → check-access; 1009 → too-large; 4503 → busy; 4401/4400/4429 → reconnect", () => {
  const actor = "01937a2c-1b2c-7d3e-8f40-123456789abc";
  expect(closeAction(4410, actor)).toEqual({ kind: "deleted", actorUserId: actor });
  expect(closeAction(4410, "")).toEqual({ kind: "deleted" });
  expect(closeAction(4410, "bukan-uuid")).toEqual({ kind: "deleted" });
  expect(closeAction(4403, "")).toEqual({ kind: "check-access" });
  expect(closeAction(4404, "")).toEqual({ kind: "check-access" });
  expect(closeAction(1009, "")).toEqual({ kind: "too-large" }); // one message over 1 MiB, the page need not be full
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

const FULL = { kind: "full", text: "Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain.", tone: "warning" };
const REJECTED = { kind: "rejected", text: "Perubahan terakhir tidak bisa disimpan.", tone: "danger" };

test("bannerFor: the banner texts and which one shows", () => {
  const failing = { kind: "failing", text: "Halaman ini belum bisa disimpan. Salin isi Anda untuk berjaga-jaga.", tone: "warning" };
  const tooLarge = { kind: "too-large", text: "Perubahan terakhir terlalu besar untuk disimpan. Salin isi Anda, lalu muat ulang.", tone: "danger" };
  const show = (flags: Partial<CollabInput["flags"]>) => bannerFor({ ...ok, flags: { ...NO_FLAGS, ...flags } });
  expect(show({})).toBeNull();
  expect(show({ failing: true })).toEqual(failing);
  expect(show({ rejected: true })).toEqual(REJECTED);
  expect(show({ full: true })).toEqual(FULL);
  expect(show({ tooLarge: true })).toEqual(tooLarge);
  expect(show({ tooLarge: true })!.text).not.toContain("2 MB");
  // The cause that the person can act on comes first.
  expect(show({ failing: true, rejected: true })).toEqual(REJECTED);
  expect(show({ failing: true, rejected: true, tooLarge: true })).toEqual(tooLarge);
  expect(show({ failing: true, rejected: true, tooLarge: true, full: true })).toEqual(FULL);
});

test.each<[string, Partial<CollabInput>, unknown]>([
  ["read mode, nothing of mine unsaved", { mode: "read" }, null],
  ["read mode after an archive, with unsaved text", { mode: "read", unsynced: true }, REJECTED],
  ["the same while reconnecting", { mode: "read", unsynced: true, inSync: false, msOutOfSync: 1_000 }, REJECTED],
  ["collab turned off, with unsaved text", { collabDisabled: true, unsynced: true }, REJECTED],
  ["collab turned off", { collabDisabled: true }, null],
  ["read mode with unsaved text on a full page", { mode: "read", unsynced: true, flags: { ...NO_FLAGS, full: true } }, FULL],
  ["write mode: still being saved", { unsynced: true }, null],
])("bannerFor: unsaved text does not hide behind a read-only chip: %s", (_name, over, want) => {
  expect(bannerFor({ ...ok, ...over })).toEqual(want);
});

// The other side of the wire. collab/ comes with the lane merge; until then this is skipped.
const COLLAB = path.resolve(import.meta.dirname, "../../../collab/src");
describe.skipIf(!existsSync(COLLAB))(`the collab server's own lists (skipped without ${COLLAB})`, () => {
  const read = (name: string) => readFileSync(path.join(COLLAB, name), "utf8");

  test("every close code has its action", () => {
    const table = read("limits.ts").match(/export const CLOSE = Object\.freeze\(\{([^}]*)\}/)?.[1] ?? "";
    const codes = [...table.matchAll(/(\w+): (\d+)/g)].map((m) => [m[1], closeAction(Number(m[2]), "").kind]);
    expect(Object.fromEntries(codes)).toEqual({
      MALFORMED: "reconnect", UNAUTHORIZED: "reconnect", FORBIDDEN: "check-access", LOAD_REFUSED: "check-access",
      PAGE_DELETED: "deleted", RATE_LIMITED: "reconnect", BUSY: "busy", TOO_BIG: "too-large",
    });
  });

  // Absent before 3b T16d.
  test("every close that an update causes has its action", () => {
    const limits = read("limits.ts");
    const codes = Object.fromEntries([...limits.matchAll(/^  ([A-Z_]+): (\d+),/gm)].map((m) => [m[1], Number(m[2])]));
    const table = limits.match(/export const CLOSE_UPDATE = Object\.freeze\(\{([\s\S]*?)\n\}\);/)?.[1];
    if (table === undefined) return;
    const actions = [...table.matchAll(/code: (?:CLOSE\.(\w+)|(\d+)), reason: "(\w+)"/g)].map(([, name, code, reason]) => [reason, closeAction(name ? codes[name] : Number(code), reason).kind]);
    expect(Object.fromEntries(actions)).toEqual({ malformed: "reconnect", refused: "refused", schema: "schema", resync: "reconnect", work: "reconnect" });
  });

  test("every stateless message is known here", () => {
    const union = read("stateless.ts").match(/export type StatelessMsg =([\s\S]*?);\n\n/)?.[1] ?? "";
    const names = [...union.matchAll(/type: "(\w+)"/g)].map((m) => m[1]);
    expect(names.sort()).toEqual(["page_busy", "page_full", "save_failing", "save_rejected", "saved"]);
    for (const type of names) expect(statelessAction(JSON.stringify({ type, content_rev: 1 })), type).not.toBeNull();
  });
});

test("close reason `schema`: the server does not know what is in this tab's document; no reconnect, its own banner, the text to copy", () => {
  for (const code of [4400, 4409, 4422]) expect(closeAction(code, "schema")).toEqual({ kind: "schema" });
  expect(authFailureAction("schema")).toEqual({ kind: "schema" });
  expect(closeAction(4400, "")).toEqual({ kind: "reconnect" });
  expect(closeAction(4499, "resync")).toEqual({ kind: "reconnect" }); // whatever number it gets
  const flags = { ...NO_FLAGS, schema: true };
  expect(bannerFor({ ...ok, flags })).toEqual({ kind: "schema", text: "Halaman ini dibuka dengan versi aplikasi yang berbeda. Salin isi Anda, lalu muat ulang.", tone: "danger" });
  expect(chipFor({ ...dropped, unsynced: true, flags })).toBeNull();
});

test("tokenUserId reads the uid of a token as Go signs it (its golden vector)", () => {
  const vector = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../../api/internal/pages/testdata/collab-token-vector.json"), "utf8")) as { token: string; claims: { uid: string } };
  expect(tokenUserId(vector.token)).toBe(vector.claims.uid);
  for (const bad of ["", "t", "v1.%%%.mac", `v1.${btoa("null")}.mac`, `v1.${btoa('{"uid":1}')}.mac`]) expect(tokenUserId(bad)).toBeNull();
});

test("never 'Tersimpan' while the server says that it cannot store, or refused to", () => {
  const i: CollabInput = { opened: true, syncedOnce: true, msSinceOpen: 0, inSync: true, msOutOfSync: 0, online: true, unsynced: false, mode: "write", collabDisabled: false, busy: false, sessionEnded: false, flags: NO_FLAGS };
  expect(chipFor(i)?.text).toBe("Tersimpan");
  expect(chipFor({ ...i, flags: { ...NO_FLAGS, failing: true } })).toBeNull();
  expect(chipFor({ ...i, flags: { ...NO_FLAGS, rejected: true } })).toBeNull();
  expect(chipFor({ ...i, unsynced: true, flags: { ...NO_FLAGS, failing: true } })?.kind).toBe("saving");
});

test("close reason `refused`: the server does not take what this tab sends; no reconnect, its own banner", () => {
  expect(closeAction(4400, "refused")).toEqual({ kind: "refused" });
  expect(closeAction(1000, "refused")).toEqual({ kind: "refused" }); // the CLOSE message carries only the reason
  expect(closeAction(4406, "")).toEqual({ kind: "schema" });
  expect(closeAction(4409, "resync")).toEqual({ kind: "reconnect" });
  const flags = { ...NO_FLAGS, refused: true };
  expect(bannerFor({ flags, mode: "write", collabDisabled: false, unsynced: true })).toEqual({ kind: "refused", text: "Server menolak perubahan terakhir Anda, jadi tidak disimpan. Salin isi Anda, lalu muat ulang.", tone: "danger" });
  expect(chipFor({ opened: true, syncedOnce: true, msSinceOpen: 0, inSync: false, msOutOfSync: 0, online: true, unsynced: true, mode: "write", collabDisabled: false, busy: false, sessionEnded: false, flags })).toBeNull();
});
