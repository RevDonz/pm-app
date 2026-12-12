// The page editor's connection, without React or Yjs: what to say about it (spec §5.6.9) and what a close,
// a refusal or a message from the collab server means (plan ruling P12). useCollabPage feeds it.

export interface CollabInput {
  /** The editor has started: it asks for a token or is connected. Before that there is nothing to say. */
  opened: boolean;
  /** The document has been in step with the server at least once, so the editor (not the REST copy) shows. */
  syncedOnce: boolean;
  msSinceOpen: number;
  connected: boolean;
  /** Since the connection was lost; 0 while connected. */
  msDisconnected: number;
  /** navigator.onLine */
  online: boolean;
  /**
   * Some change made here is not confirmed as stored: not yet accepted by collab (the provider's
   * unsyncedChanges), or accepted but made after the last `saved` message.
   */
  unsynced: boolean;
  /** content_rev of the last `saved` message; null before the first (a page that is only read stays null). */
  lastSavedRev: number | null;
  mode: "write" | "read";
  /** collab-token answered 503 collab_disabled (G50). */
  collabDisabled: boolean;
  /** Close 4503, or a page_busy message; until the next successful sync or save. */
  busy: boolean;
  /** collab-token answered 401. */
  sessionEnded: boolean;
}

export interface EditorChip {
  kind: "session-ended" | "collab-off" | "read" | "offline" | "disconnected" | "busy" | "connecting" | "reconnecting" | "saving" | "saved";
  text: string;
  tone: "muted" | "warning";
}

/** Unsynced for longer: the REST copy shows, read-only; until then a skeleton. */
export const CONNECT_GRACE_MS = 3_000;
/** Disconnected for longer: the chip warns. */
export const DISCONNECTED_WARN_MS = 30_000;

const chip = (kind: EditorChip["kind"], text: string, tone: EditorChip["tone"] = "muted"): EditorChip => ({ kind, text, tone });

/**
 * The chip above the editor; null: none (the first 3 s, while the skeleton shows). States that waiting does not
 * change come first. In read mode nothing is ever stored, so the connection is not mentioned either: no text
 * there may promise that something gets saved.
 */
export function chipFor(i: CollabInput): EditorChip | null {
  if (i.sessionEnded) return chip("session-ended", "Sesi Anda berakhir. Salin isi Anda, lalu masuk lagi.", "warning");
  if (!i.opened) return null;
  if (i.collabDisabled) return chip("collab-off", "Mode baca: edit bersama sedang tidak tersedia.");
  const opening = !i.syncedOnce && i.msSinceOpen <= CONNECT_GRACE_MS;
  if (i.mode === "read") return opening ? null : chip("read", "Hanya baca");
  if (!i.online) return chip("offline", "Anda sedang offline. Jangan tutup tab ini sampai tersimpan.");
  if (i.syncedOnce && !i.connected && i.msDisconnected > DISCONNECTED_WARN_MS) {
    return chip("disconnected", "Belum tersambung. Perubahan Anda belum tersimpan; jangan tutup tab ini.", "warning");
  }
  if (i.busy) return chip("busy", "Server sedang sibuk. Mencoba lagi…");
  if (opening) return null;
  if (!i.syncedOnce) return chip("connecting", "Menyambungkan… Isi ditampilkan hanya baca sampai tersambung.");
  if (!i.connected) return chip("reconnecting", "Menyambung ulang… Perubahan Anda aman di tab ini.");
  return i.unsynced ? chip("saving", "Menyimpan…") : chip("saved", "Tersimpan");
}

export interface EditorBanner {
  kind: "full" | "rejected" | "failing";
  text: string;
  tone: "warning" | "danger";
}

/** One banner at a time, the one the person can act on first. */
export function bannerFor(flags: { failing: boolean; rejected: boolean; full: boolean }): EditorBanner | null {
  if (flags.full) return { kind: "full", text: "Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain.", tone: "warning" };
  if (flags.rejected) return { kind: "rejected", text: "Perubahan terakhir tidak bisa disimpan.", tone: "danger" };
  if (flags.failing) return { kind: "failing", text: "Halaman ini belum bisa disimpan. Salin isi Anda untuk berjaga-jaga.", tone: "warning" };
  return null;
}

/**
 * - reconnect: the provider tries again with a new token;
 * - check-access: ask GET /api/pages/{id} first, then afterAccessCheck;
 * - deleted: the page went to the trash (by actorUserId, when known);
 * - full: no automatic reconnect, the same message would be refused again;
 * - busy: reconnect, with the busy chip.
 */
export interface CloseAction {
  kind: "reconnect" | "check-access" | "deleted" | "full" | "busy";
  actorUserId?: string;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** What to do after the collab server closed the socket. Anything unknown is a lost connection. */
export function closeAction(code: number, reason: string): CloseAction {
  switch (code) {
    case 4403:
    case 4404:
      return { kind: "check-access" };
    case 4410:
      return UUID.test(reason) ? { kind: "deleted", actorUserId: reason } : { kind: "deleted" };
    case 1009:
      return { kind: "full" };
    case 4503:
      return { kind: "busy" };
    default:
      return { kind: "reconnect" };
  }
}

/** The close code in an authentication failure's reason ("4403"); null when it has none. */
export function authFailureCode(reason: string): number | null {
  return /^\d{4}$/.test(reason) ? Number(reason) : null;
}

/** The same for a refusal that Hocuspocus reports as an authentication failure, before any close. */
export function authFailureAction(reason: string): CloseAction {
  return closeAction(authFailureCode(reason) ?? 4401, "");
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
