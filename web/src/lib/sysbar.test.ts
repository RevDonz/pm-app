import { expect, test } from "vitest";
import type { SocketStatus } from "@/lib/sync/socket";
import { FIRST_CONNECT_DELAY_MS, SHOW_DELAY_MS, SYS_SHORT_TEXT, SYS_TEXT, pickSysMessage, sysMessageOn } from "./sysbar";

const T0 = 1_000_000;
const pick = (status: SocketStatus, elapsed: number, o: { everOpened?: boolean; outdated?: boolean; notOpenSince?: number | null } = {}) =>
  pickSysMessage({
    status,
    notOpenSince: o.notOpenSince === undefined ? (status === "open" ? null : T0) : o.notOpenSince,
    everOpened: o.everOpened ?? true,
    outdated: o.outdated ?? false,
    now: T0 + elapsed,
  });

test("nothing for a drop that recovers within 1.5 s", () => {
  expect(SHOW_DELAY_MS).toBe(1500);
  expect(pick("reconnecting", 0)).toBeNull();
  expect(pick("reconnecting", SHOW_DELAY_MS - 1)).toBeNull();
  expect(pick("connecting", SHOW_DELAY_MS - 1)).toBeNull();
  expect(pick("open", 0)).toBeNull();
});

test("reconnecting after 1.5 s not open; connecting before the first open only after 3 s", () => {
  expect(FIRST_CONNECT_DELAY_MS).toBe(3000);
  expect(pick("reconnecting", SHOW_DELAY_MS)).toBe("reconnecting");
  // connecting after the socket was open once reads as reconnecting.
  expect(pick("connecting", SHOW_DELAY_MS)).toBe("reconnecting");
  // First load: a slow first connect gets 3 s.
  expect(pick("connecting", SHOW_DELAY_MS, { everOpened: false })).toBeNull();
  expect(pick("connecting", FIRST_CONNECT_DELAY_MS - 1, { everOpened: false })).toBeNull();
  expect(pick("connecting", FIRST_CONNECT_DELAY_MS, { everOpened: false })).toBe("reconnecting");
  // Not open but no start time known: nothing yet.
  expect(pick("reconnecting", 10_000, { notOpenSince: null })).toBeNull();
});

test("offline and outdated show at once", () => {
  expect(pick("offline", 0)).toBe("offline");
  expect(pick("offline", 0, { everOpened: false })).toBe("offline");
  expect(pick("open", 0, { outdated: true })).toBe("outdated");
  expect(pick("connecting", 0, { outdated: true, everOpened: false })).toBe("outdated");
  expect(SYS_TEXT).toEqual({
    reconnecting: "Menyambung ulang… Data akan diperbarui otomatis.",
    offline: "Anda sedang offline. Data diperbarui lagi saat koneksi kembali.",
    failing: "Belum bisa tersambung ke server. Data mungkin belum terbaru.",
    outdated: "Versi baru pm-app sudah tersedia. Muat ulang supaya semua fitur berjalan normal. Draf Anda tetap aman.",
  });
  expect(SYS_SHORT_TEXT).toEqual({ outdated: "Versi baru tersedia. Muat ulang; draf Anda tetap aman." });
});

test("priority: offline > outdated > failing > reconnecting", () => {
  const late = 60_000;
  expect(pick("offline", late, { outdated: true })).toBe("offline");
  expect(pick("failing", late, { outdated: true })).toBe("outdated");
  expect(pick("reconnecting", late, { outdated: true })).toBe("outdated");
  expect(pick("failing", late)).toBe("failing");
  expect(pick("reconnecting", late)).toBe("reconnecting");
});

test("hidden at once when open", () => {
  // Even with a stale start time, open means no connection notice.
  expect(pick("open", 60_000, { notOpenSince: T0 })).toBeNull();
  expect(pick("open", 60_000, { notOpenSince: T0, outdated: true })).toBe("outdated");
});

test("no text calls a web page 'Halaman': that is a feature now", () => {
  for (const t of [...Object.values(SYS_TEXT), ...Object.values(SYS_SHORT_TEXT)]) expect(t).not.toMatch(/halaman/i);
});

test("on the page editor only offline and outdated show: its own chip tells about the connection", () => {
  for (const path of ["/p/BIL/pages/01937a2c", "/p/BIL/pages/01937a2c/"]) {
    expect((["reconnecting", "failing", "offline", "outdated", null] as const).map((m) => sysMessageOn(path, m))).toEqual([null, null, "offline", "outdated", null]);
  }
  for (const path of ["/p/BIL/pages", "/p/BIL/pages/", "/p/BIL/pages/trash", "/p/BIL", "/", null]) expect(sysMessageOn(path, "reconnecting")).toBe("reconnecting");
});
