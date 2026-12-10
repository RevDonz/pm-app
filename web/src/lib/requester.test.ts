import { describe, expect, test } from "vitest";
import {
  EMAIL_INVALID,
  NOTE_MAX,
  REASON_MAX,
  checkCloseReason,
  checkNote,
  checkRequesterEmail,
  confirmationLabel,
  emailStatusText,
} from "./requester";

describe("checkRequesterEmail", () => {
  test("trims and lowercases a valid address", () => {
    expect(checkRequesterEmail("  Sari@Contoh.ID ", { required: true })).toEqual({ ok: true, value: "sari@contoh.id" });
  });
  test("required: blank is an error, and so is a malformed address", () => {
    expect(checkRequesterEmail("   ", { required: true })).toEqual({ ok: false, error: "Email pemohon wajib diisi" });
    expect(checkRequesterEmail("bukan-email", { required: true })).toEqual({ ok: false, error: EMAIL_INVALID });
    expect(checkRequesterEmail("a b@c.id", { required: true })).toEqual({ ok: false, error: EMAIL_INVALID });
  });
  test("optional: blank clears the requester", () => {
    expect(checkRequesterEmail("", { required: false })).toEqual({ ok: true, value: "" });
    expect(checkRequesterEmail("x@", { required: false })).toEqual({ ok: false, error: EMAIL_INVALID });
  });
  test("the invalid text is the server's", () => {
    expect(EMAIL_INVALID).toBe("Format email pemohon tidak valid");
  });
});

describe("checkNote", () => {
  test("allows up to 2000 characters, counted as characters not bytes", () => {
    expect(checkNote("a".repeat(NOTE_MAX))).toBeNull();
    expect(checkNote("😀".repeat(NOTE_MAX))).toBeNull();
    expect(checkNote("a".repeat(NOTE_MAX + 1))).toBe("Catatan maksimal 2000 karakter");
    expect(checkNote(`  ${"a".repeat(NOTE_MAX)}  \n`)).toBeNull(); // the server trims first
  });
});

describe("checkCloseReason", () => {
  test("is required once trimmed, and at most 1000 characters", () => {
    expect(checkCloseReason("   ")).toEqual({ ok: false, error: "Isi alasan menutup tanpa konfirmasi" });
    expect(checkCloseReason("  sudah dibahas  ")).toEqual({ ok: true, value: "sudah dibahas" });
    expect(checkCloseReason("a".repeat(REASON_MAX))).toMatchObject({ ok: true });
    expect(checkCloseReason("a".repeat(REASON_MAX + 1))).toEqual({ ok: false, error: "Alasan maksimal 1000 karakter" });
  });
});

describe("labels", () => {
  test("confirmation statuses", () => {
    expect(confirmationLabel("pending")).toBe("Menunggu");
    expect(confirmationLabel("confirmed")).toBe("Sudah sesuai");
    expect(confirmationLabel("rejected")).toBe("Belum sesuai");
    expect(confirmationLabel("expired")).toBe("Kedaluwarsa");
    expect(confirmationLabel("cancelled")).toBe("Dibatalkan");
    expect(confirmationLabel("weird")).toBe("weird");
  });
  test("email statuses", () => {
    expect(emailStatusText("sent")).toBe("terkirim");
    expect(emailStatusText("queued")).toBe("mengirim…");
    expect(emailStatusText("sending")).toBe("mengirim…");
    expect(emailStatusText("failed")).toBe("gagal");
    expect(emailStatusText(undefined)).toBeNull();
  });
});
