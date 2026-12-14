// Project webhooks (spec §5.9.8): types, texts, form logic and requests of Pengaturan proyek › Webhook.
// A signing secret is in two answers only (create, rotate) and goes from there into RevealSecret: it is never
// put in a query or a mutation, whose caches would keep it.

import { useQuery } from "@tanstack/react-query";
import { formatJakarta } from "./activity";
import { ApiError, apiFetch, isLostAnswer, newMutationId } from "./api";

/** webhooks.WebhookDTO. It has no secret. */
export interface WebhookDTO {
  id: string;
  project_id: string;
  url: string;
  description: string | null;
  /** null: every type, later ones included. */
  event_types: string[] | null;
  state: "active" | "paused" | "failing" | "owner_lost";
  paused_reason: "admin" | "gone" | "restore" | "owner_reset" | null;
  retrying: boolean;
  owner: { id: string; name: string };
  last_seq: number;
  project_seq: number;
  /** Events waiting, an upper bound counted up to PENDING_CAP. */
  pending: number;
  last_status: number | null;
  last_error: string | null;
  last_delivered_at: string | null;
  failing_since: string | null;
  next_attempt_at: string | null;
  attempt: number;
  gap: WebhookGap | null;
  created_at: string;
}

export interface WebhookGap {
  from_seq: number;
  to_seq: number;
  reason: "pruned" | "restore" | "skipped";
  at: string | null;
}

/** webhooks.DeliveryDTO: one attempt. `attempt` 0: an event that could not be read, skipped without a request. */
export interface Delivery {
  id: string;
  delivery_id: string;
  /** null for a ping. */
  seq: number | null;
  event_type: string;
  attempt: number;
  status: number | null;
  error_kind: "timeout" | "connect" | "blocked_address" | "redirect" | "http" | null;
  error: string | null;
  duration_ms: number;
  at: string;
}

export const MAX_WEBHOOKS = 10;
/** The api stops counting here: 1000 means "1000 or more". */
const PENDING_CAP = 1000;
/** The delivery log keeps this many per webhook. */
export const MAX_DELIVERIES = 100;

// --- Texts ---------------------------------------------------------------------------------------------------

export type StateTone = "success" | "warning" | "neutral" | "danger";

export function stateChip(w: WebhookDTO): { label: "Aktif" | "Mencoba ulang" | "Dijeda" | "Gagal, dihentikan" | "Pemilik kehilangan akses"; tone: StateTone } {
  switch (w.state) {
    case "paused":
      return { label: "Dijeda", tone: "neutral" };
    case "failing":
      return { label: "Gagal, dihentikan", tone: "danger" };
    case "owner_lost":
      return { label: "Pemilik kehilangan akses", tone: "danger" };
    default:
      return w.attempt > 0 ? { label: "Mencoba ulang", tone: "warning" } : { label: "Aktif", tone: "success" };
  }
}

const clock = new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Asia/Jakarta" });

/** "14.32" (WIB) */
export function clockWIB(iso: string): string {
  return clock.format(Date.parse(iso)).replace(":", ".");
}

/** An api error text inside a sentence: "Alamat tujuan diblokir." brings its own full stop. */
const inline = (error: string) => error.replace(/\.$/, "");

/** "Percobaan ke-3 gagal (HTTP 500). Dicoba lagi 14.32." (WIB) */
export function retryText(w: WebhookDTO): string {
  const why = w.last_error ? ` (${inline(w.last_error)})` : "";
  const next = w.next_attempt_at ? ` Dicoba lagi ${clockWIB(w.next_attempt_at)}.` : "";
  return `Percobaan ke-${w.attempt} gagal${why}.${next}`;
}

/** Why a webhook is paused; null when an admin paused it (the chip says enough). */
export function pausedText(w: WebhookDTO): string | null {
  switch (w.paused_reason) {
    case "gone":
      return "Penerima menjawab 410 (sudah tidak ada).";
    case "restore":
      return "Dijeda setelah pemulihan database. Periksa URL, lalu Lanjutkan.";
    case "owner_reset":
      return `Dijeda karena password pemilik (${w.owner.name}) direset. Periksa URL, lalu Lanjutkan.`;
    default:
      return null;
  }
}

/**
 * The line under a webhook's state. An active webhook can carry an error without retrying: deliveries held up
 * by a fault of the server itself, or the last failure before a resume or a new URL. Failing and owner_lost
 * have their banner instead.
 */
export function statusNote(w: WebhookDTO): string | null {
  if (w.state === "paused") return pausedText(w);
  if (w.state !== "active") return null;
  if (w.attempt > 0) return retryText(w);
  if (!w.last_error) return null;
  return w.last_error.startsWith("Pengiriman ") ? w.last_error : `Pengiriman terakhir gagal (${inline(w.last_error)}).`;
}

export function failingText(w: WebhookDTO): string {
  const since = w.failing_since ? ` sejak ${formatJakarta(w.failing_since)}` : "";
  const why = w.last_error ? `: ${inline(w.last_error)}` : "";
  return `Pengiriman gagal${since}${why}. Event yang tertunda disimpan paling lama 37 hari sejak terjadi; setelah itu dilewati.`;
}

export function ownerLostText(w: WebhookDTO): string {
  return `Pemilik webhook (${w.owner.name}) tidak lagi punya akses ke proyek ini. Pengiriman dihentikan.`;
}

export function gapReasonText(reason: WebhookGap["reason"]): string {
  switch (reason) {
    case "pruned":
      return "terlalu lama tertunda";
    case "restore":
      return "database dipulihkan dari backup";
    default:
      return "dilewati oleh admin";
  }
}

export function gapText(gap: WebhookGap): string {
  const range = gap.from_seq === gap.to_seq ? `#${gap.from_seq}` : `#${gap.from_seq}–#${gap.to_seq}`;
  return `Event ${range} tidak terkirim (${gapReasonText(gap.reason)}). Penerima sebaiknya menyinkronkan ulang lewat API.`;
}

export function pendingCount(n: number): string {
  return n >= PENDING_CAP ? `${PENDING_CAP}+` : String(n);
}

/** "Antrean 3 event", or null when nothing waits. */
export function queueText(w: WebhookDTO): string | null {
  return w.pending > 0 ? `Antrean ${pendingCount(w.pending)} event` : null;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function deliveryEventText(d: Delivery): string {
  return d.event_type === "webhook.ping" ? "Ping" : d.event_type;
}

export function deliveryOk(d: Delivery): boolean {
  return d.attempt > 0 && d.error_kind === null && d.status !== null && d.status >= 200 && d.status < 300;
}

/** The HTTP code, or what went wrong before there was one. */
export function deliveryStatusText(d: Delivery): string {
  if (d.attempt === 0) return "Tidak terbaca, dilewati";
  switch (d.error_kind) {
    case "timeout":
      return "Waktu habis";
    case "connect":
      return "Gagal tersambung";
    case "blocked_address":
      return "Alamat tujuan diblokir.";
    case "redirect":
      return "Redirect tidak diikuti";
    default:
      return d.status === null ? (d.error ?? "Gagal") : String(d.status);
  }
}

/** What an admin can do about the newest delivery when it failed; null when there is nothing to do. */
export function adviceText(d: Delivery | undefined): string | null {
  if (!d || deliveryOk(d)) return null;
  if (d.attempt === 0) return "Satu event tidak bisa dibaca dan tidak dikirim. Sinkronkan ulang penerima lewat API bila datanya harus lengkap.";
  switch (d.error_kind) {
    case "timeout":
      return "Penerima harus menjawab 2xx dalam 10 detik. Simpan event dulu di penerima, proses belakangan.";
    case "connect":
      return "Penerima tidak bisa dihubungi. Periksa alamat, port, sertifikat, dan apakah layanannya berjalan.";
    case "blocked_address":
      return "Alamat ini bukan alamat publik yang boleh dituju. Ubah URL, atau minta pengelola server mengizinkannya.";
    case "redirect":
      return "Penerima mengalihkan ke alamat lain. Isi URL dengan alamat akhirnya.";
  }
  if (d.status === 410) return "Penerima menyatakan alamat ini sudah tidak ada. Ubah URL, atau hapus webhook ini.";
  if (d.status === 401 || d.status === 403) return "Penerima menolak permintaan ini. Periksa token di URL dan rahasia penanda tangan di penerima.";
  if (d.status !== null && d.status < 500) return "Penerima menolak permintaan ini. Periksa URL dan log penerima.";
  return "Penerima menjawab dengan error. Periksa log penerima.";
}

// --- Event types ---------------------------------------------------------------------------------------------

/** Every type of the api's EventTypesV1, once, in its order (webhooks.test.ts compares them). */
export const EVENT_GROUPS: { label: string; types: { type: string; label: string }[] }[] = [
  {
    label: "Task",
    types: [
      { type: "item.created", label: "Dibuat" },
      { type: "item.updated", label: "Diubah" },
      { type: "item.deleted", label: "Dihapus atau diarsipkan" },
    ],
  },
  {
    label: "Komentar",
    types: [
      { type: "comment.created", label: "Ditulis" },
      { type: "comment.updated", label: "Diubah" },
      { type: "comment.deleted", label: "Dihapus" },
    ],
  },
  {
    label: "Relasi",
    types: [
      { type: "relation.created", label: "Dibuat" },
      { type: "relation.deleted", label: "Dihapus" },
    ],
  },
  {
    label: "Lampiran",
    types: [
      { type: "attachment.created", label: "Ditambahkan" },
      { type: "attachment.deleted", label: "Dihapus" },
    ],
  },
  {
    label: "Status & Label",
    types: [
      { type: "status.updated", label: "Status diubah" },
      { type: "label.created", label: "Label dibuat" },
      { type: "label.updated", label: "Label diubah" },
      { type: "label.deleted", label: "Label dihapus" },
    ],
  },
  {
    label: "Siklus & Modul",
    types: [
      { type: "cycle.created", label: "Siklus dibuat" },
      { type: "cycle.updated", label: "Siklus diubah" },
      { type: "cycle.deleted", label: "Siklus dihapus" },
      { type: "module.created", label: "Modul dibuat" },
      { type: "module.updated", label: "Modul diubah" },
      { type: "module.deleted", label: "Modul dihapus" },
    ],
  },
  {
    label: "Halaman",
    types: [
      { type: "page.created", label: "Dibuat" },
      { type: "page.updated", label: "Judul atau letak diubah" },
      { type: "page.deleted", label: "Dihapus" },
      { type: "page.restored", label: "Dipulihkan" },
    ],
  },
  {
    label: "Proyek",
    types: [
      { type: "project.updated", label: "Diubah" },
      { type: "project.resync", label: "Perlu sinkron ulang" },
    ],
  },
];

export function eventTypesText(types: string[] | null): string {
  return types === null ? "Semua event" : `${types.length} jenis event`;
}

// --- The form ------------------------------------------------------------------------------------------------

export interface WebhookDraft {
  url: string;
  description: string;
  /** null: every event. */
  eventTypes: string[] | null;
}

export function toDraft(w: WebhookDTO | null): WebhookDraft {
  return { url: w?.url ?? "", description: w?.description ?? "", eventTypes: w?.event_types ?? null };
}

const DRAFT_FIELDS = ["url", "description", "eventTypes"] as const;
export type DraftField = (typeof DRAFT_FIELDS)[number];

/** The same value as far as the api is concerned: surrounding spaces and the order of the types do not count. */
function same(field: DraftField, a: WebhookDraft, b: WebhookDraft): boolean {
  if (field !== "eventTypes") return a[field].trim() === b[field].trim();
  if (a.eventTypes === null || b.eventTypes === null) return a.eventTypes === b.eventTypes;
  return [...a.eventTypes].sort().join() === [...b.eventTypes].sort().join();
}

export interface WebhookChange {
  url?: string;
  description?: string | null;
  event_types?: string[] | null;
}

/** The PATCH for a draft: only what differs, so a field nobody touched here is never written back. */
export function changeOf(base: WebhookDraft, draft: WebhookDraft): WebhookChange {
  const out: WebhookChange = {};
  if (!same("url", base, draft)) out.url = draft.url.trim();
  if (!same("description", base, draft)) out.description = draft.description.trim() || null;
  if (!same("eventTypes", base, draft)) out.event_types = draft.eventTypes;
  return out;
}

/**
 * Another admin changed the webhook while its form is open (`base` → `theirs`): an untouched field takes the
 * new value (`taken`), a field edited here keeps the edit and is named (`conflicts`), so saving over the
 * other change is a decision and not an accident.
 */
export function mergeDraft(base: WebhookDraft, draft: WebhookDraft, theirs: WebhookDraft): { draft: WebhookDraft; taken: DraftField[]; conflicts: DraftField[] } {
  const next = { ...draft };
  const taken: DraftField[] = [];
  const conflicts: DraftField[] = [];
  for (const f of DRAFT_FIELDS) {
    if (same(f, base, theirs) || same(f, draft, theirs)) continue;
    if (same(f, base, draft)) {
      Object.assign(next, { [f]: theirs[f] });
      taken.push(f);
    } else conflicts.push(f);
  }
  return { draft: next, taken, conflicts };
}

export interface WebhookErrors {
  url?: string;
  description?: string;
  events?: string;
  form?: string;
}

export function validateWebhookDraft(d: WebhookDraft): WebhookErrors {
  const errors: WebhookErrors = {};
  if (d.url.trim() === "") errors.url = "URL wajib diisi.";
  if ([...d.description.trim()].length > 200) errors.description = "Keterangan maksimal 200 karakter, satu baris.";
  if (d.eventTypes?.length === 0) errors.events = "Pilih minimal satu event.";
  return errors;
}

const FIELD_OF: Record<string, keyof WebhookErrors> = {
  invalid_webhook_url: "url",
  webhook_url_rejected: "url",
  invalid_description: "description",
  invalid_event_types: "events",
};

/** The api's message at the field it is about; everything else (limits, 429, 503 project_busy) at the form. */
export function webhookErrorText(err: unknown): WebhookErrors {
  if (isLostAnswer(err)) return { form: "Koneksi terputus. Perubahan mungkin sudah tersimpan: periksa daftar webhook sebelum mencoba lagi." };
  const e = err as ApiError;
  return { [FIELD_OF[e.code] ?? "form"]: e.message };
}

// --- Requests ------------------------------------------------------------------------------------------------

/** A slow DNS lookup and a wait for the project's lock (15 s) both fit. */
const WRITE_TIMEOUT_MS = 30_000;

function write<T>(path: string, method: "POST" | "PATCH" | "DELETE", json?: unknown): Promise<T> {
  return apiFetch<T>(path, { method, json, mutationId: newMutationId(), cache: "no-store", timeoutMs: WRITE_TIMEOUT_MS });
}
const at = (id: string, rest = "") => `/api/webhooks/${encodeURIComponent(id)}${rest}`;

/** `secret` is the only copy there will ever be: hand it to RevealSecret and nowhere else. */
export function createWebhook(projectId: string, d: WebhookDraft): Promise<{ webhook: WebhookDTO; secret: string }> {
  return write(`/api/projects/${encodeURIComponent(projectId)}/webhooks`, "POST", {
    url: d.url.trim(),
    description: d.description.trim() || null,
    event_types: d.eventTypes,
  });
}
export const patchWebhook = (id: string, change: WebhookChange & { state?: "paused" }) => write<{ webhook: WebhookDTO }>(at(id), "PATCH", change);
export const deleteWebhook = (id: string) => write<void>(at(id), "DELETE");
export const pingWebhook = (id: string) => write<{ delivery_id: string }>(at(id, "/ping"), "POST");
export const resumeWebhook = (id: string, from: "cursor" | "now", takeOver: boolean) => write<{ webhook: WebhookDTO }>(at(id, "/resume"), "POST", { from, take_over: takeOver });
/** `secret`: see createWebhook. `previous_valid_until` null: the old one stopped at once. */
export const rotateSecret = (id: string, immediate: boolean) =>
  write<{ secret: string; previous_valid_until: string | null }>(at(id, "/rotate-secret"), "POST", { immediate });

export const webhooksKey = (projectId: string) => ["webhooks", projectId] as const;
export const deliveriesKey = (webhookId: string) => ["webhook-deliveries", webhookId] as const;

/** Webhook changes are never project events (spec §5.9): the list asks again while the page is in view. */
const REFRESH_MS = 15_000;
/** After Kirim ping: every 2 s for 30 s. */
const BURST_MS = 2_000;
export const BURST_FOR_MS = 30_000;

/** A refusal is final (no longer an admin, webhook gone): asking again every few seconds would not change it. */
const every = (ms: number) => (q: { state: { error: Error | null } }) => {
  const e = q.state.error;
  return e instanceof ApiError && e.status >= 400 && e.status < 500 ? (false as const) : ms;
};

export const fetchWebhooks = async (projectId: string) => (await apiFetch<{ webhooks: WebhookDTO[] }>(`/api/projects/${encodeURIComponent(projectId)}/webhooks`)).webhooks;

export function useWebhooks(projectId: string) {
  return useQuery({ queryKey: webhooksKey(projectId), queryFn: () => fetchWebhooks(projectId), refetchInterval: every(REFRESH_MS) });
}

/** The delivery log, newest first; `burstUntil` (epoch ms): refetch quickly until then. */
export function useDeliveries(webhookId: string, burstUntil: number) {
  return useQuery({
    queryKey: deliveriesKey(webhookId),
    queryFn: async () => (await apiFetch<{ deliveries: Delivery[] }>(at(webhookId, "/deliveries"))).deliveries,
    refetchInterval: (q) => every(Date.now() < burstUntil ? BURST_MS : REFRESH_MS)(q),
    staleTime: 0,
  });
}

// --- Gap banner, closed per device -----------------------------------------------------------------------------

const gapKey = (w: WebhookDTO) => `pm.webhookGap.${w.id}.${w.gap?.to_seq}`;
const listeners = new Set<() => void>();
/** Closed in this tab, also when the browser refuses localStorage. */
const closed = new Set<string>();

/** True when there is no gap to show, or it was closed on this device. */
export function gapDismissed(w: WebhookDTO): boolean {
  if (!w.gap || closed.has(gapKey(w))) return true;
  try {
    return localStorage.getItem(gapKey(w)) !== null;
  } catch {
    return false;
  }
}

export function dismissGap(w: WebhookDTO): void {
  closed.add(gapKey(w));
  try {
    localStorage.setItem(gapKey(w), "1");
  } catch {
    /* private mode or full: closed for this tab only */
  }
  listeners.forEach((l) => l());
}

export function subscribeGaps(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}
