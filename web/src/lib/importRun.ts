// What the Trello, Jira and Linear imports share while one runs: how long to wait, which failures leave the
// outcome open (the UNCERTAIN state, spec §5.10.4), and a mark that survives a reload of the tab.

import { ApiError } from "./api";

export const IMPORT_SOURCES = ["trello", "jira", "linear"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];
export const SOURCE_NAME: Record<ImportSource, string> = { trello: "Trello", jira: "Jira", linear: "Linear" };

export const UNCERTAIN =
  "Impor belum pasti selesai. Buka papan untuk memeriksa. Mengimpor lagi aman: task yang sudah masuk akan dilewati.";
export const RUNNING = "Mengimpor… Jangan tutup tab ini.";
/** The note on every source's review step (§5.10.4, exact copy). */
export const HOLDS = "Impor besar menahan perubahan di proyek ini hingga satu menit.";
export const FILE_TOO_LARGE = "Berkas terlalu besar (maks. 20 MB).";

/** The api allows 2 minutes for the upload, 30 s for the project lock, then the import itself (about 10 s at its limit). */
export const IMPORT_DEADLINE_MS = 240_000;
/** A preview: the 2 minutes of upload and a few seconds to read the file. */
export const PREVIEW_DEADLINE_MS = 150_000;

/**
 * True when a failed import may still have been written: the answer was lost (connection, timeout, a broken
 * body) or the server failed. 503 project_busy is the exception among the 5xx: the api gave up waiting before
 * it wrote anything.
 */
export function isUncertain(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  if (err.code === "project_busy") return false;
  return err.status === 0 || err.status >= 500 || err.code === "bad_response";
}

/** A failed preview or a refused import in words: the api's own message, or why there is none. */
export function importErrorText(err: unknown): string {
  if (!(err instanceof ApiError)) return "Terjadi kesalahan. Coba lagi.";
  if (err.code === "network") return "Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.";
  if (err.code === "timeout") return `${err.message}. Coba lagi.`;
  if (err.code === "bad_response") return `${err.message}. Coba lagi.`;
  if (err.code === "http_error") {
    // A proxy answered, not the api.
    if (err.status === 413) return FILE_TOO_LARGE;
    if (err.status >= 500) return "Terjadi kesalahan pada server. Coba lagi.";
  }
  return err.message;
}

/**
 * Runs `run` with a signal that aborts after `ms` of wall-clock time: a laptop that slept through an import
 * gives up within a second of waking, instead of waiting out a timer that stood still on a dead connection.
 * Past the deadline it rejects with ApiError "timeout"; `caller`'s own abort passes through as it is.
 */
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
  const ctl = new AbortController();
  const end = Date.now() + ms;
  let late = false;
  const stop = () => ctl.abort();
  if (caller?.aborted) stop();
  caller?.addEventListener("abort", stop, { once: true });
  const timer = setInterval(() => {
    if (Date.now() < end) return;
    late = true;
    stop();
  }, 1_000);
  try {
    return await run(ctl.signal);
  } catch (err) {
    if (late) throw new ApiError(0, "timeout", "Server tidak merespons");
    throw err;
  } finally {
    clearInterval(timer);
    caller?.removeEventListener("abort", stop);
  }
}

// --- the mark of an import whose outcome this tab does not know yet (sessionStorage: survives a reload, not the tab).
// It holds the source only: never a file name or anything from the file.

const markKey = (userId: string, projectId: string) => `pm-import:${userId}:${projectId}`;

export function markImport(userId: string, projectId: string, source: ImportSource): void {
  try {
    sessionStorage.setItem(markKey(userId, projectId), source);
  } catch {
    // no storage: a reload starts from scratch; importing again is safe anyway
  }
}

export function clearImportMark(userId: string, projectId: string): void {
  try {
    sessionStorage.removeItem(markKey(userId, projectId));
  } catch {
    // ignore
  }
}

export function readImportMark(userId: string, projectId: string): ImportSource | null {
  try {
    const v = sessionStorage.getItem(markKey(userId, projectId));
    return IMPORT_SOURCES.find((s) => s === v) ?? null;
  } catch {
    return null;
  }
}
