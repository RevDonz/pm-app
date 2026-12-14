// System bar rules (spec §5.1 "Bilah sistem"): which one notice, if any, the
// app shows about its connection or an update. Pure; SystemBar.tsx feeds it
// the socket status, when it last left "open" and the clock.

import { isPageEditor } from "@/lib/pages";
import type { SocketStatus } from "@/lib/sync/socket";

export type SysMessage = "offline" | "outdated" | "failing" | "reconnecting";

/** A connection that is not open for this long gets a notice (shorter drops show nothing). */
export const SHOW_DELAY_MS = 1500;
/** The first connection of a page load gets longer before "Menyambung ulang…". */
export const FIRST_CONNECT_DELAY_MS = 3000;

export const SYS_TEXT: Record<SysMessage, string> = {
  // The bar shows everywhere, so not "Papan"; and "Halaman" is a feature, never a web page (G93).
  reconnecting: "Menyambung ulang… Data akan diperbarui otomatis.",
  offline: "Anda sedang offline. Data diperbarui lagi saat koneksi kembali.",
  failing: "Belum bisa tersambung ke server. Data mungkin belum terbaru.",
  outdated: "Versi baru {app} sudah tersedia. Muat ulang supaya semua fitur berjalan normal. Draf Anda tetap aman.",
};

/** SYS_TEXT with the app's name in it. */
export const sysText = (msg: SysMessage, appName: string): string => SYS_TEXT[msg].replace("{app}", () => appName);

/**
 * Shorter copy for the 24 px desktop strip, where the full text would be cut
 * off. The full SYS_TEXT stays for screen readers, the tooltip and phones (which wrap).
 */
export const SYS_SHORT_TEXT: Partial<Record<SysMessage, string>> = {
  outdated: "Versi baru tersedia. Muat ulang; draf Anda tetap aman.",
};

/** Announced to screen readers only, when a connection notice goes away because the socket is open again. */
export const RECOVERED_TEXT = "Tersambung kembali.";

export interface SysInput {
  status: SocketStatus;
  /** When the status last left "open" (or tracking began while not open); null while open. */
  notOpenSince: number | null;
  /** The socket has been open at least once on this page. */
  everOpened: boolean;
  /** The server speaks a newer protocol than this bundle. */
  outdated: boolean;
  now: number;
}

/**
 * One notice at a time, by priority: offline > outdated > failing >
 * reconnecting (connecting reads as reconnecting). Offline and outdated show
 * at once; the others only once the socket has not been open for
 * SHOW_DELAY_MS (FIRST_CONNECT_DELAY_MS while still connecting for the first
 * time). Open hides every connection notice at once.
 */
export function pickSysMessage(i: SysInput): SysMessage | null {
  if (i.status === "offline") return "offline";
  if (i.outdated) return "outdated";
  if (i.status === "open" || i.notOpenSince === null) return null;
  if (i.now - i.notOpenSince < showDelay(i.status, i.everOpened)) return null;
  return i.status === "failing" ? "failing" : "reconnecting";
}

/** How long a not-open status waits before its notice shows. */
export function showDelay(status: SocketStatus, everOpened: boolean): number {
  return status === "connecting" && !everOpened ? FIRST_CONNECT_DELAY_MS : SHOW_DELAY_MS;
}

/**
 * What the bar shows on this route. The page editor (/p/[key]/pages/[id]) tells about its connection itself
 * (EditorStatusChip): two notices at once would confuse, and "failing" would offer Muat ulang next to text that
 * is not saved yet (G93).
 */
export function sysMessageOn(pathname: string | null, msg: SysMessage | null): SysMessage | null {
  return isPageEditor(pathname) && (msg === "reconnecting" || msg === "failing") ? null : msg;
}
