import { apiFetch, ApiError } from "./api";

/** What GET/POST /api/r/{token} return (Task 13). Nothing internal is in here. */
export interface PublicView {
  app_name: string;
  key: string;
  title: string;
  status_category: string;
  status_name: string;
  note: string | null;
  confirmation: { id: string; status: string } | null;
  thread: { kind: "member" | "requester"; author_name: string; body_text: string; created_at: string }[];
  can_reply: boolean;
}

export const COMMENT_MAX = 5000;
export const MSG_REJECT_REQUIRED = "Tulis apa yang belum sesuai";
export const MSG_REPLY_REQUIRED = "Tulis balasan Anda dulu";
export const MSG_TOO_LONG = `Komentar maksimal ${COMMENT_MAX} karakter`;
export const MSG_NETWORK = "Tidak dapat terhubung. Coba lagi.";
export const MSG_INVALID_LINK = "Tautan ini sudah tidak berlaku. Hubungi tim developer bila masih ada kendala.";

/** The action this visitor just took in this page view (not persisted). */
export type LastAction = null | { kind: "confirm"; confirmationId: string } | { kind: "reject"; confirmationId: string } | { kind: "reply" };

export type Banner = null | "thanks" | "answered" | "rejected" | "replied";

export interface ViewModel {
  /** Result message shown above the details. */
  banner: Banner;
  /** The "Sudah sesuai" / "Belum sesuai" choice is open for this visitor. */
  showConfirmation: boolean;
  /** The reply box is shown. */
  showReply: boolean;
}

/**
 * Pure state machine for the page. "Terima kasih" is only claimed when the
 * server says THIS confirmation (the id we sent) is confirmed; a stale or
 * duplicate answer lands on "sudah dijawab" instead.
 */
export function deriveView(r: PublicView, last: LastAction): ViewModel {
  const pending = r.can_reply && r.confirmation?.status === "pending";
  let banner: Banner = null;
  if (last?.kind === "confirm" || last?.kind === "reject") {
    const mine = r.confirmation?.id === last.confirmationId;
    const want = last.kind === "confirm" ? "confirmed" : "rejected";
    banner = mine && r.confirmation?.status === want ? (last.kind === "confirm" ? "thanks" : "rejected") : "answered";
  } else if (last?.kind === "reply") {
    banner = "replied";
  }
  return { banner, showConfirmation: pending, showReply: r.can_reply && !pending };
}

/** Maps a failed request to the sentence the visitor sees. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError && err.status !== 0 && err.code !== "network" && err.code !== "timeout" && err.code !== "http_error") return err.message;
  return MSG_NETWORK;
}

export const isInvalidLink = (err: unknown) => err instanceof ApiError && err.status === 404;

const base = (token: string) => `/api/r/${encodeURIComponent(token)}`;

export const fetchView = (token: string, signal?: AbortSignal) => apiFetch<PublicView>(base(token), { signal, cache: "no-store" });

export const sendConfirm = (token: string, confirmationId: string) =>
  apiFetch<PublicView>(`${base(token)}/confirm`, { method: "POST", json: { confirmation_id: confirmationId } });

export const sendReject = (token: string, confirmationId: string, comment: string) =>
  apiFetch<PublicView>(`${base(token)}/reject`, { method: "POST", json: { confirmation_id: confirmationId, comment } });

export const sendReply = (token: string, comment: string) =>
  apiFetch<PublicView>(`${base(token)}/reply`, { method: "POST", json: { comment } });

/** Client-side check mirroring the server (trimmed, required, <= 5000 characters). */
export function checkComment(raw: string, requiredMsg: string): { ok: true; value: string } | { ok: false; error: string } {
  const v = raw.trim();
  if (v === "") return { ok: false, error: requiredMsg };
  if ([...v].length > COMMENT_MAX) return { ok: false, error: MSG_TOO_LONG };
  return { ok: true, value: v };
}
