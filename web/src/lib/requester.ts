import { EMAIL } from "./quickadd";

export const EMAIL_INVALID = "Format email pemohon tidak valid";
export const EMAIL_REQUIRED = "Email pemohon wajib diisi";
export const NOTE_MAX = 2000;
export const REASON_MAX = 1000;
export const NAME_MAX = 100;

const chars = (s: string) => [...s].length;

export type EmailCheck = { ok: true; value: string } | { ok: false; error: string };

/** A requester email as the server stores it (trimmed, lowercase). `required: false` lets blank through (it clears the requester). */
export function checkRequesterEmail(raw: string, opts: { required: boolean }): EmailCheck {
  const v = raw.trim().toLowerCase();
  if (v === "") return opts.required ? { ok: false, error: EMAIL_REQUIRED } : { ok: true, value: "" };
  return EMAIL.test(v) ? { ok: true, value: v } : { ok: false, error: EMAIL_INVALID };
}

/** Shown wherever a requester has a name but no email address. */
export const NO_EMAIL_NOTE = "Tanpa email — pemohon tidak menerima email konfirmasi.";

export function checkName(raw: string): string | null {
  return chars(raw.trim()) > NAME_MAX ? "Nama pemohon maksimal 100 karakter" : null;
}

/** The optional note to the requester (counted trimmed, like the server); null means fine. */
export function checkNote(raw: string): string | null {
  return chars(raw.trim()) > NOTE_MAX ? `Catatan maksimal ${NOTE_MAX} karakter` : null;
}

export const noteLength = chars;

export type ReasonCheck = { ok: true; value: string } | { ok: false; error: string };

/** The reason for closing without the requester's confirmation: required, trimmed, at most 1000. */
export function checkCloseReason(raw: string): ReasonCheck {
  const v = raw.trim();
  if (v === "") return { ok: false, error: "Isi alasan menutup tanpa konfirmasi" };
  if (chars(v) > REASON_MAX) return { ok: false, error: `Alasan maksimal ${REASON_MAX} karakter` };
  return { ok: true, value: v };
}

/** Status of the latest confirmation round, in Indonesian. */
export function confirmationLabel(status: string): string {
  switch (status) {
    case "pending":
      return "Menunggu";
    case "confirmed":
      return "Sudah sesuai";
    case "rejected":
      return "Belum sesuai";
    case "expired":
      return "Kedaluwarsa";
    case "cancelled":
      return "Dibatalkan";
    default:
      return status;
  }
}

/** Requester email outbox status as words; null when there is none. */
export function emailStatusText(status: string | undefined | null): string | null {
  switch (status) {
    case "sent":
      return "terkirim";
    case "failed":
      return "gagal";
    case "queued":
    case "sending":
      return "mengirim…";
    default:
      return null;
  }
}
