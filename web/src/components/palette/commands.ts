// The palette's commands (spec §5.11): which exist in the current context,
// their labels and shortcut hints, and the options of the nested levels. Pure:
// the palette host (PaletteProvider) runs them with the existing mutation hooks.

import { PRIORITY_LABEL, sortedStatuses } from "@/lib/board";
import type { LevelId } from "@/lib/palette";
import type { Cycle, Item, Label, Member, Priority, Status, StatusCategory } from "@/lib/types";
import { itemReadOnly } from "@/lib/readOnly";
import { todayWIB } from "@/lib/wib";

export type CommandId =
  | "new-task"
  | "go-board"
  | "go-list"
  | "go-cycles"
  | "go-modules"
  | "go-intake"
  | "go-archive"
  | "go-inbox"
  | "theme"
  | "shortcuts"
  | "status"
  | "assign"
  | "assign-me"
  | "priority"
  | "labels"
  | "cycle"
  | "copy-link"
  | "archive"
  | "delete";

export interface CommandSpec {
  id: CommandId;
  label: string;
  /** Shortcut hint: ["N"], or a "G then B" sequence ["G", "B"]. */
  keys?: string[];
  /** The command opens this nested level instead of running. */
  level?: LevelId;
  /** Extra words it is found by. */
  keywords?: string;
  /** Destructive: shown in the danger colour. */
  danger?: boolean;
}

/** The task whose panel is open, with what the commands need to know about it. */
export interface TaskContext {
  item: Item;
  statuses: Status[];
  /** Every item of the store (for open sub-tasks). */
  items: Iterable<Item>;
  /** The project is archived: read-only, so nothing is archived or deleted from it. */
  projectArchived?: boolean;
}

/**
 * The task is read-only (an archived task, or any task of an archived project):
 * no "Arsipkan task" and no "Hapus task" (the panel's read-only rule; in an
 * archived project the api answers 409 project_archived).
 */
export function taskReadOnly(t: TaskContext): boolean {
  return itemReadOnly(t.item, !!t.projectArchived);
}

export interface CommandContext {
  /** The project page on screen (its key), or null elsewhere. */
  projectKey: string | null;
  /** The project's api speaks protocol 3 (cycles, modules, intake, archive exist). */
  fase2: boolean;
  task: TaskContext | null;
  /** The shortcuts overlay registered itself (Task 37). */
  shortcutsHelp: boolean;
}

const CLOSED: ReadonlySet<StatusCategory> = new Set(["done", "cancelled"]);

/**
 * Why the task cannot be archived, or null when it can (spec §5.4): it must be
 * in a Selesai/Dibatalkan status, not an intake request, and have no sub-task
 * that is not closed (awaiting confirmation counts as open, F23).
 */
export function archiveBlockReason(t: TaskContext): "not_closed" | "intake" | "open_subtasks" | null {
  const category = (id: string) => t.statuses.find((s) => s.id === id)?.category;
  const state = t.item.intake_state ?? null;
  if (state !== null && state !== "accepted") return "intake";
  const c = category(t.item.status_id);
  if (!c || !CLOSED.has(c)) return "not_closed";
  for (const it of t.items) {
    if (it.parent_id !== t.item.id || it.id === t.item.id) continue;
    const cc = category(it.status_id);
    if (!cc || !CLOSED.has(cc)) return "open_subtasks";
  }
  return null;
}

/** The commands for this context: the open task's first, then the general ones. */
export function buildCommands(ctx: CommandContext): CommandSpec[] {
  const out: CommandSpec[] = [];
  const t = ctx.task;
  if (t) {
    out.push(
      { id: "status", label: "Ubah status…", keys: ["S"], level: "status", keywords: "pindahkan" },
      { id: "assign", label: "Tugaskan ke…", keys: ["A"], level: "assign", keywords: "assignee anggota" },
      { id: "assign-me", label: "Tugaskan ke saya", keys: ["I"], keywords: "assignee" },
      { id: "priority", label: "Ubah prioritas…", keys: ["P"], level: "priority" },
      { id: "labels", label: "Ubah label…", keys: ["L"], level: "labels" },
    );
    if (ctx.fase2) out.push({ id: "cycle", label: "Pindah ke siklus…", level: "cycle", keywords: "sprint" });
    out.push({ id: "copy-link", label: "Salin tautan task", keywords: "link url" });
    if (!taskReadOnly(t)) {
      if (ctx.fase2 && archiveBlockReason(t) === null) out.push({ id: "archive", label: "Arsipkan task" });
      out.push({ id: "delete", label: "Hapus task", danger: true });
    }
  }
  if (ctx.projectKey) {
    out.push(
      { id: "new-task", label: "Buat task baru", keys: ["N"], keywords: "tambah" },
      { id: "go-board", label: "Ke Papan", keys: ["G", "B"], keywords: "board kanban" },
      { id: "go-list", label: "Ke Daftar", keys: ["G", "L"], keywords: "list tabel" },
    );
    if (ctx.fase2) {
      out.push(
        { id: "go-cycles", label: "Ke Siklus", keys: ["G", "C"], keywords: "sprint" },
        { id: "go-modules", label: "Ke Modul", keys: ["G", "M"] },
        { id: "go-intake", label: "Ke Intake", keys: ["G", "T"], keywords: "permintaan" },
        { id: "go-archive", label: "Ke Arsip", keys: ["G", "A"] },
      );
    }
  }
  out.push({ id: "go-inbox", label: "Buka Inbox", keys: ["G", "I"], keywords: "notifikasi" });
  out.push({ id: "theme", label: "Ganti tema", level: "theme", keywords: "terang gelap sistem mode" });
  if (ctx.shortcutsHelp) out.push({ id: "shortcuts", label: "Pintasan keyboard", keys: ["?"], keywords: "bantuan shortcut" });
  return out;
}

/** "G lalu B" / "N" for a shortcut hint. */
export function keysText(keys: string[]): string {
  return keys.join(" lalu ");
}

/** The route a navigation command goes to, for the project `key`. */
export function commandHref(id: CommandId, key: string): string | null {
  const base = `/p/${encodeURIComponent(key)}`;
  switch (id) {
    case "go-board":
      return `${base}?view=board`;
    case "go-list":
      return `${base}?view=list`;
    case "go-cycles":
      return `${base}/cycles`;
    case "go-modules":
      return `${base}/modules`;
    case "go-intake":
      return `${base}/intake`;
    case "go-archive":
      return `${base}/archive`;
    case "go-inbox":
      return "/inbox";
    default:
      return null;
  }
}

/** One choice of a nested level. */
export interface LevelOption {
  id: string;
  label: string;
  /** Already the value (shown with a check). */
  checked?: boolean;
  /** Leading glyph (emoji or colour dot handled by the renderer). */
  emoji?: string;
}

export interface LevelData {
  item: Item | null;
  statuses: Status[];
  members: Member[];
  labels: Label[];
  cycles: Iterable<Cycle>;
  meId: string;
  theme: string;
  now?: number;
}

const PRIORITIES: Priority[] = ["urgent", "high", "medium", "low", "none"];
const PRIORITY_EMOJI: Record<Priority, string> = { urgent: "🔴", high: "🟠", medium: "🟡", low: "🔵", none: "⚪" };

/** The choices of a level, for the open task. */
export function levelOptions(level: LevelId, d: LevelData): LevelOption[] {
  const it = d.item;
  switch (level) {
    case "status":
      // Like the board's move menu: every status, the current one checked.
      return sortedStatuses(d.statuses).map((s) => ({ id: s.id, label: s.name, checked: it?.status_id === s.id }));
    case "assign": {
      const members = [...d.members].sort((a, b) => (a.id === d.meId ? -1 : b.id === d.meId ? 1 : a.name.localeCompare(b.name, "id")));
      return members.map((m) => ({ id: m.id, label: m.id === d.meId ? `${m.name} (saya)` : m.name, checked: it?.assignee_ids.includes(m.id) }));
    }
    case "priority":
      return PRIORITIES.map((p) => ({ id: p, label: p === "none" ? "Tanpa prioritas" : PRIORITY_LABEL[p], emoji: PRIORITY_EMOJI[p], checked: it?.priority === p }));
    case "labels":
      return [...d.labels].sort((a, b) => a.name.localeCompare(b.name, "id")).map((l) => ({ id: l.id, label: l.name, checked: it?.label_ids.includes(l.id) }));
    case "cycle": {
      // An ended cycle takes no new tasks (F31); the one the task is in stays listed.
      const today = todayWIB(d.now);
      const cur = it?.cycle_id ?? null;
      const open = [...d.cycles].filter((c) => c.end_date >= today || c.id === cur).sort((a, b) => a.start_date.localeCompare(b.start_date));
      return [{ id: "none", label: "Tanpa siklus", checked: cur === null }, ...open.map((c) => ({ id: c.id, label: c.name, checked: cur === c.id }))];
    }
    case "theme":
      return [
        { id: "light", label: "Terang", emoji: "☀️", checked: d.theme === "light" },
        { id: "dark", label: "Gelap", emoji: "🌙", checked: d.theme === "dark" },
        { id: "system", label: "Sistem", emoji: "💻", checked: d.theme === "system" },
      ];
    case "archive":
      return [];
  }
}
