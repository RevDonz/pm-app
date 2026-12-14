import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "./api";
import { clearImportMark, importErrorText, isUncertain, markImport, readImportMark, withDeadline } from "./importRun";

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.useRealTimers());

test("a lost answer is uncertain; a refusal is not", () => {
  expect(isUncertain(new ApiError(0, "network", "x"))).toBe(true);
  expect(isUncertain(new ApiError(0, "timeout", "x"))).toBe(true);
  expect(isUncertain(new ApiError(500, "internal", "x"))).toBe(true);
  expect(isUncertain(new ApiError(504, "http_error", "x"))).toBe(true);
  expect(isUncertain(new ApiError(200, "bad_response", "x"))).toBe(true);
  expect(isUncertain(new TypeError("boom"))).toBe(true);
  // Nothing was written: definite refusals.
  expect(isUncertain(new ApiError(503, "project_busy", "x"))).toBe(false);
  expect(isUncertain(new ApiError(400, "upload_timeout", "x"))).toBe(false);
  expect(isUncertain(new ApiError(429, "import_busy", "x"))).toBe(false);
  expect(isUncertain(new ApiError(422, "too_many_labels", "x"))).toBe(false);
});

test("the api's message is shown, also for project_busy; a proxy's 413 has words", () => {
  expect(importErrorText(new ApiError(503, "project_busy", "Proyek sedang sibuk. Coba lagi sebentar."))).toBe("Proyek sedang sibuk. Coba lagi sebentar.");
  expect(importErrorText(new ApiError(413, "http_error", "Permintaan gagal (413)"))).toBe("Berkas terlalu besar (maks. 20 MB).");
  expect(importErrorText(new ApiError(0, "timeout", "Server tidak merespons"))).toBe("Server tidak merespons. Coba lagi.");
  expect(importErrorText(new ApiError(0, "network", "x"))).toBe("Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.");
  expect(importErrorText(new ApiError(502, "http_error", "Permintaan gagal (502)"))).toBe("Terjadi kesalahan pada server. Coba lagi.");
});

test("the mark of a running import is per user and project", () => {
  markImport("u1", "p1", "jira");
  expect(readImportMark("u1", "p1")).toBe("jira");
  expect(readImportMark("u2", "p1")).toBeNull();
  expect(readImportMark("u1", "p2")).toBeNull();
  clearImportMark("u1", "p1");
  expect(readImportMark("u1", "p1")).toBeNull();
  sessionStorage.setItem("pm-import:u1:p1", "bogus");
  expect(readImportMark("u1", "p1")).toBeNull();
});

test("withDeadline goes by the clock on the wall: a laptop that slept past it gives up on waking", async () => {
  vi.useFakeTimers();
  const hang = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("x", "AbortError"))));
  const p = withDeadline(240_000, hang);
  const seen = expect(p).rejects.toMatchObject({ code: "timeout" });
  vi.setSystemTime(Date.now() + 3_600_000); // asleep: the clock moved, no timer ran
  await vi.advanceTimersByTimeAsync(1_000);
  await seen;
});

test("withDeadline passes the caller's own abort through", async () => {
  const ctl = new AbortController();
  const p = withDeadline(1_000, (s) => new Promise<never>((_, reject) => s.addEventListener("abort", () => reject(new DOMException("x", "AbortError")))), ctl.signal);
  ctl.abort();
  await expect(p).rejects.toMatchObject({ name: "AbortError" });
});
