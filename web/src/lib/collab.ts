// The page editor's connection, without React or Yjs: what to say about it (spec §5.6.9) and what a close,
// a refusal or a message from the collab server means (plan ruling P12). useCollabPage feeds it.

/** What the banner is about. Set by messages and closes; the hook clears them when a later save succeeds. */
export interface EditorFlags {
  /** `save_failing`: the server keeps trying. */
  failing: boolean;
  /** `save_rejected`. */
  rejected: boolean;
  /** `page_full`: the page is at 2 MiB. */
  full: boolean;
  /** Close 1009: one message was over 1 MiB (a huge paste). The page need not be full; nothing reconnects. */
  tooLarge: boolean;
  /** Close reason `schema`: this tab's document has nodes that the server does not know. Nothing reconnects. */
  schema: boolean;
  /** Close reason `refused`: the server does not take what this tab sends. Nothing reconnects. */
  refused: boolean;
}
export const NO_FLAGS: EditorFlags = { failing: false, rejected: false, full: false, tooLarge: false, schema: false, refused: false };

export interface CollabInput {
  /** The editor has started: it asks for a token or is connected. Before that there is nothing to say. */
  opened: boolean;
  /** The document has been in step with the server at least once, so the editor (not the REST copy) shows. */
  syncedOnce: boolean;
  msSinceOpen: number;
  /**
   * The provider is synced now. Not "the socket is open": the server can accept a socket and refuse it at once
   * (4503, 4429), again and again, and that must not restart msOutOfSync.
   */
  inSync: boolean;
  /** Since it was last in sync; 0 while it is. */
  msOutOfSync: number;
  /** navigator.onLine */
  online: boolean;
  /**
   * A change made here is not confirmed as stored (unsyncedAfter). Also in read mode: text typed just before
   * the project was archived. Not the provider's unsyncedChanges: that is 1 during every handshake.
   */
  unsynced: boolean;
  mode: "write" | "read";
  /** collab-token answered 503 collab_disabled (G50). */
  collabDisabled: boolean;
  /** Close 4503, or a page_busy message; until the next successful sync or save. */
  busy: boolean;
  /** collab-token answered 401. */
  sessionEnded: boolean;
  flags: EditorFlags;
}

/**
 * `unsynced` after an event: "edit" is a change of the document made in this tab (a transaction whose origin is
 * not the provider), "saved" the server's message. The message only counts when the provider has nothing left
 * to send (unsyncedChanges 0): else something was typed after the server read the text that it saved.
 */
export function unsyncedAfter(was: boolean, e: { type: "edit" } | { type: "saved"; providerUnsynced: number }): boolean {
  return e.type === "edit" || (was && e.providerUnsynced > 0);
}

export interface EditorChip {
  kind: "session-ended" | "collab-off" | "read" | "offline" | "disconnected" | "busy" | "connecting" | "reconnecting" | "saving" | "saved";
  text: string;
  tone: "muted" | "warning";
}

/** Unsynced for longer: the REST copy shows, read-only; until then a skeleton. */
export const CONNECT_GRACE_MS = 3_000;
/** Out of sync for longer: the chip warns. */
export const DISCONNECTED_WARN_MS = 30_000;

const chip = (kind: EditorChip["kind"], text: string, tone: EditorChip["tone"] = "muted"): EditorChip => ({ kind, text, tone });

const SAVED = chip("saved", "Tersimpan");

/**
 * The chip above the editor; null: none (the first 3 s, while the skeleton shows). States that waiting does not
 * change come first. In read mode nothing is ever stored, so the connection is not mentioned either: no text
 * there may promise that something gets saved. The same when the banner says that saving has stopped. Unsaved
 * text in those states is the banner's: bannerFor.
 */
export function chipFor(i: CollabInput): EditorChip | null {
  if (i.sessionEnded) return chip("session-ended", "Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.", "warning");
  if (!i.opened) return null;
  if (i.collabDisabled) return chip("collab-off", "Mode baca: edit bersama sedang tidak tersedia.");
  const opening = !i.syncedOnce && i.msSinceOpen <= CONNECT_GRACE_MS;
  if (i.mode === "read") return opening ? null : chip("read", "Hanya baca");
  if (i.flags.rejected) return null; // never "Tersimpan" after the server said no
  if (i.flags.full || i.flags.tooLarge || i.flags.schema || i.flags.refused) return i.inSync && i.online && !i.unsynced ? SAVED : null;
  if (!i.online) return chip("offline", "Anda sedang offline. Jangan tutup tab ini sampai tersimpan.");
  if (i.syncedOnce && !i.inSync && i.msOutOfSync > DISCONNECTED_WARN_MS) {
    return chip("disconnected", "Belum tersambung. Perubahan Anda belum tersimpan; jangan tutup tab ini.", "warning");
  }
  if (i.busy) return chip("busy", "Server sedang sibuk. Mencoba lagi…");
  if (opening) return null;
  if (!i.syncedOnce) return chip("connecting", "Menyambungkan… Isi ditampilkan hanya baca sampai tersambung.");
  if (!i.inSync) return chip("reconnecting", "Menyambung ulang… Perubahan Anda aman di tab ini.");
  if (i.unsynced) return chip("saving", "Menyimpan…");
  return i.flags.failing ? null : SAVED;
}

export interface EditorBanner {
  kind: "full" | "too-large" | "schema" | "refused" | "rejected" | "failing";
  text: string;
  tone: "warning" | "danger";
}

/**
 * One banner at a time, the one the person can act on first; every one comes with "Salin isi sebagai teks".
 * In read mode, or with collab turned off, unsaved text will never be stored: that is a rejected change, and
 * the chip next to it ("Hanya baca") does not say so.
 */
export function bannerFor(i: Pick<CollabInput, "flags" | "mode" | "collabDisabled" | "unsynced">): EditorBanner | null {
  const stranded = i.unsynced && (i.mode === "read" || i.collabDisabled);
  if (i.flags.full) return { kind: "full", text: "Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain.", tone: "warning" };
  if (i.flags.tooLarge) return { kind: "too-large", text: "Perubahan terakhir terlalu besar untuk disimpan. Salin isi Anda, lalu muat ulang.", tone: "danger" };
  if (i.flags.schema) return { kind: "schema", text: "Halaman ini dibuka dengan versi aplikasi yang berbeda. Salin isi Anda, lalu muat ulang.", tone: "danger" };
  if (i.flags.refused) return { kind: "refused", text: "Server menolak perubahan terakhir Anda, jadi tidak disimpan. Salin isi Anda, lalu muat ulang.", tone: "danger" };
  if (i.flags.rejected || stranded) return { kind: "rejected", text: "Perubahan terakhir tidak bisa disimpan.", tone: "danger" };
  if (i.flags.failing) return { kind: "failing", text: "Halaman ini belum bisa disimpan. Salin isi Anda untuk berjaga-jaga.", tone: "warning" };
  return null;
}

/**
 * - reconnect: the provider tries again with a new token;
 * - check-access: ask GET /api/pages/{id} first, then afterAccessCheck;
 * - deleted: the page went to the trash (by actorUserId, when known);
 * - too-large: no automatic reconnect, the sync would send the same message and be refused again;
 * - schema: the same, for a document that the server's version does not know (a newer tab after a rollback);
 * - refused: the same, for a change that no editor of the server's version makes;
 * - busy: reconnect, with the busy chip.
 */
export interface CloseAction {
  kind: "reconnect" | "check-access" | "deleted" | "too-large" | "schema" | "refused" | "busy";
  actorUserId?: string;
}

/** What each close of the collab server means (P12, collab/src/limits.ts). Any other code is a lost connection. */
const CLOSE_CODES: Record<number, CloseAction["kind"]> = {
  1009: "too-large",
  4403: "check-access",
  4404: "check-access",
  4406: "schema",
  4410: "deleted",
  4503: "busy",
};
/** Reasons that count more than the code. */
const CLOSE_REASONS: Record<string, CloseAction["kind"]> = { schema: "schema", refused: "refused" };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** What to do after the collab server closed the socket. */
export function closeAction(code: number, reason: string): CloseAction {
  const kind = (Object.hasOwn(CLOSE_REASONS, reason) && CLOSE_REASONS[reason]) || CLOSE_CODES[code] || "reconnect";
  return kind === "deleted" && UUID.test(reason) ? { kind, actorUserId: reason } : { kind };
}

/** The close code in an authentication failure's reason ("4403"); null when it has none. */
export function authFailureCode(reason: string): number | null {
  return /^\d{4}$/.test(reason) ? Number(reason) : null;
}

/** The same for a refusal that Hocuspocus reports as an authentication failure, before any close. */
export function authFailureAction(reason: string): CloseAction {
  return closeAction(authFailureCode(reason) ?? 4401, reason);
}

/**
 * After close 4403 or 4404 and GET /api/pages/{id} (status 0: no answer). Only a 404 ends the page: 4403 also
 * comes when the project was archived, and then the page stays open in read mode. A hidden and a deleted page
 * both answer 404, so "gone" is only said after 4404.
 */
export function afterAccessCheck(
  code: number,
  answer: { status: number; mode?: "write" | "read" },
): { kind: "revoked" | "gone" | "session-ended" | "retry" } | { kind: "reconnect"; mode: "write" | "read" } {
  if (answer.status === 404) return { kind: code === 4404 ? "gone" : "revoked" };
  if (answer.status === 401) return { kind: "session-ended" };
  if (answer.status === 200 && answer.mode) return { kind: "reconnect", mode: answer.mode };
  return { kind: "retry" };
}

/**
 * - full: the page is at 2 MiB, stop editing;
 * - busy: this one change was not applied but may fit a moment later: reconnect shortly (the sync sends it again).
 */
export type StatelessAction = { kind: "saved"; contentRev: number } | { kind: "failing" | "rejected" | "full" | "busy" };

/** A stateless message from collab (collab/src/stateless.ts); null when it is not one we know. */
export function statelessAction(payload: string): StatelessAction | null {
  let msg: { type?: unknown; content_rev?: unknown } | null;
  try {
    msg = JSON.parse(payload) as typeof msg;
  } catch {
    return null;
  }
  switch (msg?.type) {
    case "saved":
      return Number.isSafeInteger(msg.content_rev) && (msg.content_rev as number) >= 0 ? { kind: "saved", contentRev: msg.content_rev as number } : null;
    case "save_failing":
      return { kind: "failing" };
    case "save_rejected":
      return { kind: "rejected" };
    case "page_full":
      return { kind: "full" };
    case "page_busy":
      return { kind: "busy" };
    default:
      return null;
  }
}

/**
 * The uid claim of a collab token ("v1.<claims as base64url JSON>.<mac>"): whose text the socket that shows it
 * will write. null: it cannot be read. No check of the token; that is collab's.
 */
export function tokenUserId(token: string): string | null {
  try {
    const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { uid?: unknown } | null;
    return typeof claims?.uid === "string" ? claims.uid : null;
  } catch {
    return null;
  }
}
