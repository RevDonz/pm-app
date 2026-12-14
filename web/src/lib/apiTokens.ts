// Personal API tokens (spec §5.8.5): types, texts and queries of Pengaturan › Token API and Pengaturan › Semua token.
// The token itself is in one answer (POST /api/me/tokens) and goes from there into the dialog that shows it:
// it is never put in a query or a mutation, whose caches would keep it.

import { useQuery } from "@tanstack/react-query";
import { relativeTime } from "./activity";
import { apiFetch, isLostAnswer, newMutationId, type ApiError } from "./api";
import type { AdminTokenDTO, TokenDTO } from "./types";
import { formatDayMonth, formatDayMonthYear, todayWIB } from "./wib";

export type { AdminTokenDTO, TokenDTO } from "./types";

/** GET /api/me/tokens */
export interface MyTokens {
  /** Active ones, and those that ended in the last 30 days. */
  tokens: TokenDTO[];
  active_count: number;
  max: number;
}

export type TokenScope = TokenDTO["scope"];

export function scopeText(scope: TokenScope): "Baca saja" | "Baca dan tulis" {
  return scope === "write" ? "Baca dan tulis" : "Baca saja";
}

/** "Semua proyek", "BIL, OPS" or "Tidak ada proyek (sudah dihapus)"; projects the viewer may not see last, as one "Privat (2)". */
export function tokenProjectsText(t: TokenDTO): string {
  if (t.all_projects) return "Semua proyek";
  if (t.projects.length === 0) return "Tidak ada proyek (sudah dihapus)";
  const keys = t.projects.filter((p) => p.id !== null).map((p) => p.key);
  const hidden = t.projects.length - keys.length;
  if (hidden > 0) keys.push(hidden === 1 ? "Privat" : `Privat (${hidden})`);
  return keys.join(", ");
}

export function expiresText(t: TokenDTO): string {
  return formatDayMonthYear(t.expires_on);
}

/** Why a token in "Tidak aktif (30 hari terakhir)" ended. */
export function inactiveText(t: TokenDTO): string {
  if (t.revoked_at === null) return `Kedaluwarsa ${expiresText(t)}`;
  const day = formatDayMonth(todayWIB(Date.parse(t.revoked_at)));
  switch (t.revoke_reason) {
    case "admin":
      return `Dicabut admin ${day}`;
    case "password":
      return "Dicabut otomatis karena password direset";
    case "deactivated":
      return "Dicabut karena akun dinonaktifkan";
    case "restore":
      return "Dicabut setelah pemulihan database";
    default:
      return `Dicabut ${day}`;
  }
}

export function lastUsedText(at: string | null, now: number): string {
  return at === null ? "Belum pernah" : relativeTime(at, now);
}

/** The example under a new token: a placeholder, never the token itself. */
export function curlExample(origin: string): string {
  return `curl -H "Authorization: Bearer pm_…" ${origin}/api/projects`;
}

export const MAX_TOKEN_NAME = 60;
export const EXPIRY_OPTIONS = [
  { days: 30, label: "30 hari" },
  { days: 90, label: "90 hari" },
  { days: 365, label: "1 tahun" },
] as const;

export interface TokenDraft {
  name: string;
  scope: TokenScope;
  /** null: every project the owner can see, now and later. */
  projectIds: string[] | null;
  days: (typeof EXPIRY_OPTIONS)[number]["days"];
  password: string;
}

export type TokenField = "name" | "scope" | "projects" | "expiry" | "password" | "form";
export type TokenErrors = Partial<Record<TokenField, string>>;

export function validateTokenDraft(d: TokenDraft): TokenErrors {
  const errors: TokenErrors = {};
  const length = [...d.name.trim()].length;
  if (length < 1 || length > MAX_TOKEN_NAME) errors.name = "Nama token 1–60 karakter.";
  if (d.projectIds?.length === 0) errors.projects = "Pilih minimal satu proyek.";
  if (d.password === "") errors.password = "Password wajib diisi.";
  return errors;
}

const FIELD_OF: Record<string, TokenField> = {
  wrong_password: "password",
  invalid_token_name: "name",
  invalid_scope: "scope",
  invalid_projects: "projects",
  invalid_expiry: "expiry",
};

/** The api's message at the field it is about; everything else (limit, 429, 503) at the form. */
export function tokenErrorText(err: unknown): TokenErrors {
  if (isLostAnswer(err)) return { form: "Koneksi terputus. Token mungkin sudah dibuat: periksa daftar token sebelum mencoba lagi." };
  const e = err as ApiError;
  return { [FIELD_OF[e.code] ?? "form"]: e.message };
}

/** How long to wait for an answer before saying it got lost. */
const WRITE_TIMEOUT_MS = 30_000;

/** POST /api/me/tokens. `secret` is the only copy there will ever be: hand it to RevealSecret and nowhere else. */
export function createToken(d: TokenDraft): Promise<{ token: TokenDTO; secret: string }> {
  return apiFetch("/api/me/tokens", {
    method: "POST",
    json: { name: d.name.trim(), scope: d.scope, project_ids: d.projectIds, expires_in_days: d.days, current_password: d.password },
    mutationId: newMutationId(),
    cache: "no-store",
    timeoutMs: WRITE_TIMEOUT_MS,
  });
}

/** DELETE of an own token, or (admin) of anyone's. Revoking one that already ended is fine. */
export function revokeToken(id: string, admin: boolean): Promise<void> {
  return apiFetch(`/api/${admin ? "admin" : "me"}/tokens/${encodeURIComponent(id)}`, {
    method: "DELETE",
    mutationId: newMutationId(),
    timeoutMs: WRITE_TIMEOUT_MS,
  });
}

/** Both lists sit under it: one invalidation refreshes whichever is open. */
export const tokensKey = ["api-tokens"] as const;

export function useMyTokens() {
  return useQuery({ queryKey: [...tokensKey, "me"], queryFn: () => apiFetch<MyTokens>("/api/me/tokens") });
}

export function useAdminTokens() {
  return useQuery({
    queryKey: [...tokensKey, "admin"],
    queryFn: async () => (await apiFetch<{ tokens: AdminTokenDTO[] }>("/api/admin/tokens")).tokens,
  });
}
