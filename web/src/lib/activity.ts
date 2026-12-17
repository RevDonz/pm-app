// Indonesian sentences for the activity list of an item. Pure: the snapshot
// (members, statuses, labels) is passed in so ids resolve to current names.

import { formatDueDate, PRIORITY_LABEL, TYPE_LABEL } from "./board";
import { compareInstant } from "./instant";
import type { Activity, Label, Member, Status } from "./types";
import { formatWeekdayDayMonth } from "./wib";

export interface ActivityCtx {
  members: Member[];
  statuses: Status[];
  labels: Label[];
}

type Data = Record<string, unknown>;

function asData(d: unknown): Data {
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Data) : {};
}
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function actorName(row: Activity, ctx: ActivityCtx): string {
  if (row.actor_label) return row.actor_label;
  const m = row.actor_user_id ? ctx.members.find((x) => x.id === row.actor_user_id) : undefined;
  return m?.name ?? "Sistem";
}

function userName(id: unknown, ctx: ActivityCtx): string {
  return ctx.members.find((m) => m.id === id)?.name ?? "seorang anggota";
}

/** A status/label ref `{id, name}`: the snapshot's current name wins, the logged one is the fallback. */
function statusName(ref: unknown, ctx: ActivityCtx): string {
  const r = asData(ref);
  return ctx.statuses.find((s) => s.id === r.id)?.name ?? str(r.name);
}

function labelName(d: Data, ctx: ActivityCtx): string {
  return ctx.labels.find((l) => l.id === d.label_id)?.name ?? str(d.name);
}

const priority = (v: unknown) => PRIORITY_LABEL[v as keyof typeof PRIORITY_LABEL] ?? str(v);
const type = (v: unknown) => TYPE_LABEL[v as keyof typeof TYPE_LABEL] ?? str(v);

function requesterPart(v: unknown): { name: string; email: string } {
  const r = asData(v);
  return { name: str(r.name), email: str(r.email) };
}

/** The "confirmed of total" counts of a confirmation row, when it carries them. */
function progress(d: Data): { confirmed: number; total: number } | null {
  return typeof d.confirmed === "number" && typeof d.total === "number" ? { confirmed: d.confirmed, total: d.total } : null;
}

/** One activity row as a sentence, e.g. "Andi memindahkan ke In Progress". */
export function activityText(row: Activity, ctx: ActivityCtx): string {
  const who = actorName(row, ctx);
  const d = asData(row.data);
  switch (row.kind) {
    case "created":
      return `${who} membuat task ini`;
    case "imported":
      return `${who} mengimpor task ini`;
    case "title_changed":
      return `${who} mengubah judul dari "${str(d.from)}" menjadi "${str(d.to)}"`;
    case "status_changed": {
      const to = statusName(d.to, ctx);
      return to ? `${who} memindahkan ke ${to}` : `${who} memindahkan task ini`;
    }
    case "priority_changed":
      return `${who} mengubah prioritas dari ${priority(d.from)} menjadi ${priority(d.to)}`;
    case "assignee_added":
      return `${who} menambahkan ${userName(d.user_id, ctx)} sebagai penerima tugas`;
    case "assignee_removed":
      return `${who} menghapus ${userName(d.user_id, ctx)} dari penerima tugas`;
    case "label_added":
      return `${who} menambahkan label "${labelName(d, ctx)}"`;
    case "label_removed":
      return `${who} menghapus label "${labelName(d, ctx)}"`;
    case "due_changed": {
      const from = formatDueDate(str(d.from));
      const to = formatDueDate(str(d.to));
      if (to && from) return `${who} mengubah tenggat dari ${from} menjadi ${to}`;
      if (to) return `${who} menetapkan tenggat ${to}`;
      if (from) return `${who} menghapus tenggat`;
      return `${who} mengubah tenggat`;
    }
    case "start_changed": {
      const from = formatDueDate(str(d.from));
      const to = formatDueDate(str(d.to));
      if (to && from) return `${who} mengubah tanggal mulai dari ${from} menjadi ${to}`;
      if (to) return `${who} menetapkan tanggal mulai ${to}`;
      if (from) return `${who} menghapus tanggal mulai`;
      return `${who} mengubah tanggal mulai`;
    }
    case "estimate_changed": {
      const from = typeof d.from === "number" ? d.from : null;
      const to = typeof d.to === "number" ? d.to : null;
      if (to !== null && from !== null) return `${who} mengubah estimasi dari ${from} menjadi ${to} poin`;
      if (to !== null) return `${who} menetapkan estimasi ${to} poin`;
      if (from !== null) return `${who} menghapus estimasi`;
      return `${who} mengubah estimasi`;
    }
    case "parent_changed": {
      const from = str(asData(d.from).key);
      const to = str(asData(d.to).key);
      if (to && from) return `${who} memindahkan task ini dari ${from} ke induk ${to}`;
      if (to) return `${who} menjadikan task ini sub-task dari ${to}`;
      if (from) return `${who} melepas task ini dari induk ${from}`;
      return `${who} mengubah induk task ini`;
    }
    case "requester_changed": {
      const from = requesterPart(d.from);
      const to = requesterPart(d.to);
      if (!to.email) return `${who} menghapus pemohon`;
      if (!from.email) return `${who} menetapkan pemohon ${to.name} (${to.email})`;
      return `${who} mengubah pemohon dari ${from.name} menjadi ${to.name}`;
    }
    case "requester_added": {
      const r = requesterPart(d);
      return `${who} menambahkan pemohon ${r.name || r.email}${r.name && r.email ? ` (${r.email})` : ""}`;
    }
    case "requester_removed": {
      const r = requesterPart(d);
      return `${who} menghapus pemohon ${r.name || r.email}${r.name && r.email ? ` (${r.email})` : ""}`;
    }
    case "type_changed":
      return `${who} mengubah tipe dari ${type(d.from)} menjadi ${type(d.to)}`;
    case "comment_added":
      if (d.to_requester !== true) return `${who} berkomentar`;
      // The api skipped the email past its daily limit; the comment itself was saved.
      return d.requester_email_status === "skipped" ? `${who} berkomentar untuk pemohon; emailnya tidak dikirim (batas harian)` : `${who} berkomentar dan mengirimnya ke pemohon`;
    case "confirmation_sent": {
      const round = typeof d.round === "number" && d.round > 1 ? ` (putaran ${d.round})` : "";
      const count = typeof d.count === "number" ? d.count : 1;
      if (count > 1) return `Email konfirmasi dikirim ke ${count} pemohon${round}`;
      return `${who} meminta konfirmasi dari ${str(d.to)}${round}`;
    }
    case "confirmation_acknowledged": {
      const n = progress(d);
      return n ? `${who} mengonfirmasi (${n.confirmed} dari ${n.total})` : `${who} mengonfirmasi`;
    }
    case "confirmation_confirmed": {
      const reason = str(d.reason);
      if (reason) return `${who}: ${reason}`;
      const total = typeof d.total === "number" ? d.total : 0;
      return total > 1 ? `${who} mengonfirmasi pekerjaan selesai (semua ${total} pemohon sudah mengonfirmasi)` : `${who} mengonfirmasi pekerjaan selesai`;
    }
    case "confirmation_rejected": {
      const n = progress(d);
      return `${who} menolak konfirmasi dan meminta perbaikan${n && n.total > 1 ? ` (${n.confirmed} dari ${n.total} sudah mengonfirmasi)` : ""}`;
    }
    case "confirmation_expired":
      return `${who}: ${str(d.reason) || "konfirmasi kedaluwarsa"}`;
    case "closed_without_confirmation": {
      const reason = str(d.reason);
      return `${who} menutup tanpa konfirmasi pemohon${reason ? `: ${reason}` : ""}`;
    }
    // --- T31: the intake actions (spec §5.5)
    case "intake_accepted":
      return `${who} menerima permintaan ini ke papan`;
    case "intake_declined": {
      const reason = str(d.reason);
      return `${who} menolak permintaan ini${reason ? `: ${reason}` : ""}`;
    }
    case "intake_duplicate": {
      const of = str(asData(d.item).key);
      return of ? `${who} menandai permintaan ini sebagai duplikat dari ${of}` : `${who} menandai permintaan ini sebagai duplikat`;
    }
    case "intake_snoozed": {
      const until = str(d.until);
      return /^\d{4}-\d{2}-\d{2}$/.test(until) ? `${who} menunda permintaan ini sampai ${formatWeekdayDayMonth(until)}` : `${who} menunda permintaan ini`;
    }
    case "intake_reopened":
      return `${who} membuka lagi permintaan ini`;
    // --- end T31
    case "email_failed":
      return `${who}: email ke ${str(d.to)} gagal terkirim`;
    // A cancel or decline email the api skipped (daily limit per inbox or per member); actor "Sistem".
    case "requester_email_skipped": {
      const name = str(d.requester);
      return `Email ke ${name ? `pemohon ${name}` : "pemohon"} tidak dikirim: batas harian tercapai.`;
    }
    default:
      return `${who} mengubah task ini`;
  }
}

/** Oldest first; ids are UUIDv7 so they break created_at ties in insertion order. */
export function sortActivity(rows: Activity[]): Activity[] {
  return [...rows].sort((a, b) => compareInstant(a.created_at, b.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const dateOnly = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Jakarta" });

/** "2 menit lalu"; a date once it is older than 30 days. */
export function relativeTime(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const age = now - t;
  if (age < MIN) return "baru saja"; // includes a clock slightly ahead of ours
  if (age < HOUR) return `${Math.floor(age / MIN)} menit lalu`;
  if (age < DAY) return `${Math.floor(age / HOUR)} jam lalu`;
  if (age < 30 * DAY) return `${Math.floor(age / DAY)} hari lalu`;
  return dateOnly.format(t);
}

const absolute = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Asia/Jakarta",
});

/** "11 Des 2026 03.05 WIB" */
export function formatJakarta(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return `${absolute.format(t).replace(" pukul ", " ").replace(/,/g, "")} WIB`;
}
