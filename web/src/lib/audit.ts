// The audit log viewer (Pengaturan › Audit, admins only): GET /api/admin/audit/{events,emails} and their CSV exports.
// The api labels every action in Indonesian itself; this file builds the requests and the links.

import { useInfiniteQuery } from "@tanstack/react-query";
import { apiFetch } from "./api";

/** The action groups of the filter: the part of an action before its dot (same list as the api). */
export const AUDIT_GROUPS = [
  { id: "auth", label: "Masuk dan password" },
  { id: "member", label: "Anggota" },
  { id: "token", label: "Token API" },
  { id: "webhook", label: "Webhook" },
  { id: "share", label: "Tautan publik" },
  { id: "stakeholder", label: "Stakeholder" },
  { id: "project", label: "Proyek" },
  { id: "page", label: "Halaman" },
  { id: "task", label: "Task" },
  { id: "import", label: "Impor" },
  { id: "admin", label: "Admin" },
  { id: "audit", label: "Log audit" },
] as const;

export interface AuditTarget {
  type: string;
  id?: string;
  label: string;
  project_key?: string;
  item_key?: string;
  /** The thing still exists, so it can be opened. */
  live: boolean;
}

export interface AuditEvent {
  id: string;
  at: string;
  /** "audit" (this log) or "task" (a task's own history). */
  source: "audit" | "task";
  actor_user_id: string | null;
  actor: string;
  action: string;
  label: string;
  detail: string;
  target: AuditTarget;
}

export interface AuditEmail {
  id: string;
  at: string;
  sent_at: string | null;
  kind: string;
  to: string;
  subject: string;
  status: "sent" | "queued" | "failed";
  attempts: number;
  last_error: string;
  task_id: string | null;
  task_key: string;
  task_title: string;
  project_key: string;
}

export interface EventFilter {
  user: string;
  group: string;
  from: string;
  to: string;
  q: string;
}
export interface EmailFilter {
  status: string;
  from: string;
  to: string;
  q: string;
}

export const NO_EVENT_FILTER: EventFilter = { user: "", group: "", from: "", to: "", q: "" };
export const NO_EMAIL_FILTER: EmailFilter = { status: "", from: "", to: "", q: "" };

/** The query string of a filter: only what is set, so the same filter is the same key and the same URL. */
export function auditQuery(filter: Record<string, string>, extra: Record<string, string> = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...filter, ...extra })) {
    const t = v.trim();
    if (t !== "") p.set(k, t);
  }
  const s = p.toString();
  return s === "" ? "" : `?${s}`;
}

export type AuditTab = "aktivitas" | "email";

/** The CSV of the tab with the filter that is on screen (a plain download link: the browser sends the cookie). */
export function exportUrl(tab: AuditTab, filter: Record<string, string>): string {
  return `/api/admin/audit/${tab === "email" ? "emails" : "events"}.csv${auditQuery(filter)}`;
}

/** Where a target opens, or null when it is gone or has no page of its own. */
export function targetHref(t: AuditTarget): string | null {
  if (!t.live || !t.project_key) return null;
  const key = encodeURIComponent(t.project_key);
  switch (t.type) {
    case "task":
      return t.item_key ? `/p/${key}?item=${encodeURIComponent(t.item_key)}` : null;
    case "page":
      return t.id ? `/p/${key}/pages/${encodeURIComponent(t.id)}` : null;
    case "project":
      return `/p/${key}`;
    default:
      return null;
  }
}

/** The task of an email row, as a link target. */
export function emailTaskHref(e: AuditEmail): string | null {
  return e.task_key && e.project_key ? `/p/${encodeURIComponent(e.project_key)}?item=${encodeURIComponent(e.task_key)}` : null;
}

/** What the target cell says: "KEY-3 Judul", the title, or a dash. */
export function targetText(t: AuditTarget): string {
  return [t.item_key, t.label].filter(Boolean).join(" ") || "–";
}

const KIND_LABELS: Record<string, string> = {
  invite: "Undangan",
  password_reset: "Atur ulang password",
  api_token_created: "Token API dibuat",
  awaiting_confirmation: "Minta konfirmasi",
  developer_reply: "Balasan developer",
  cancelled: "Dibatalkan",
  notification: "Notifikasi",
  webhook_notice: "Pemberitahuan webhook",
};

/** The Indonesian name of an email kind; an unknown kind shows as it is. */
export const emailKindText = (kind: string): string => KIND_LABELS[kind] ?? kind;

const STATUS_TEXT: Record<AuditEmail["status"], string> = { sent: "Terkirim", queued: "Antre", failed: "Gagal" };
export const emailStatusText = (s: AuditEmail["status"]): string => STATUS_TEXT[s] ?? s;

export const auditKey = (tab: AuditTab, filter: Record<string, string>) => ["audit", tab, filter] as const;

interface Page<T> {
  rows: T[];
  next: string | null;
}

export function useAuditEvents(filter: EventFilter) {
  return useInfiniteQuery({
    queryKey: auditKey("aktivitas", { ...filter }),
    initialPageParam: "",
    queryFn: async ({ pageParam }): Promise<Page<AuditEvent>> => {
      const r = await apiFetch<{ events: AuditEvent[]; next_cursor: string | null }>(`/api/admin/audit/events${auditQuery({ ...filter }, { cursor: pageParam })}`);
      return { rows: r.events, next: r.next_cursor };
    },
    getNextPageParam: (last) => last.next ?? undefined,
    // The log is read, not cached: coming back asks again.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function useAuditEmails(filter: EmailFilter) {
  return useInfiniteQuery({
    queryKey: auditKey("email", { ...filter }),
    initialPageParam: "",
    queryFn: async ({ pageParam }): Promise<Page<AuditEmail>> => {
      const r = await apiFetch<{ emails: AuditEmail[]; next_cursor: string | null }>(`/api/admin/audit/emails${auditQuery({ ...filter }, { cursor: pageParam })}`);
      return { rows: r.emails, next: r.next_cursor };
    },
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}
