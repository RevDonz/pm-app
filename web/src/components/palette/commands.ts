// The palette's commands (spec §5.11): which exist in the current context,
// their labels and shortcut hints, and the options of the nested levels. Pure:
// the palette host (PaletteProvider) runs them with the existing mutation hooks.

import { PRIORITY_LABEL, sortedStatuses } from "@/lib/board";
import type { LevelId } from "@/lib/palette";
import type { Cycle, Item, Label, Member, Priority, Status } from "@/lib/types";
import { archiveBlockReason } from "@/lib/archive";
import { inIntake, itemReadOnly } from "@/lib/readOnly";
import { ENABLED_LAYOUTS, LAYOUT_META, layoutOfCommand } from "@/lib/layouts";
import { todayWIB } from "@/lib/wib";

export type CommandId =
  | "new-task"
  | "new-page"
  | "go-board"
  | "go-list"
  | "go-sheet"
  | "go-calendar"
  | "go-gantt"
  | "go-cycles"
  | "go-modules"
  | "go-intake"
  | "go-pages"
  | "go-analytics"
  | "go-archive"
  | "go-inbox"
  | "go-docs"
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
  /** Every item of the store (for open sub-tasks); an array, as it may be read more than once. */
  items: readonly Item[];
  /** The project is archived: read-only, so nothing is archived or deleted from it. */
  projectArchived?: boolean;
}

/**
 * The task is read-only (an archived task, or any task of an archived project):
 * no write command at all, only "Salin tautan task" (the panel's read-only rule;
 * the api answers 409 item_archived / project_archived).
 */
export function taskReadOnly(t: TaskContext): boolean {
  return itemReadOnly(t.item, !!t.projectArchived);
}

export interface CommandContext {
  /** The project page on screen (its key), or null elsewhere. */
  projectKey: string | null;
  /** The project's api speaks protocol 3 (cycles, modules, intake, archive exist). */
  fase2: boolean;
  /** The project's api speaks protocol 4 (pages exist). */
  fase3: boolean;
  task: TaskContext | null;
  /** The shortcuts overlay registered itself (Task 37). */
  shortcutsHelp: boolean;
  /** The project on screen is archived: read-only, so there is no quick add to go to. */
  projectArchived?: boolean;
}

/**
 * Why the open task cannot be archived (lib/archive, the task menu's rule), or
 * null when it can.
 */
export function taskArchiveBlockReason(t: TaskContext): string | null {
  const category = (id: string) => t.statuses.find((s) => s.id === id)?.category;
  return archiveBlockReason(t.item, category(t.item.status_id), t.items, category);
}

/** The commands for this context: the open task's first, then the general ones. */
export function buildCommands(ctx: CommandContext): CommandSpec[] {
  const out: CommandSpec[] = [];
  const t = ctx.task;
  if (t) {
    // A read-only task (archived, or of an archived project) takes no writes: only its link can be copied.
    const writable = !taskReadOnly(t);
    // An intake request has no status, cycle or archive yet (spec §5.5: those controls are hidden; the api answers 409 item_in_intake).
    const request = inIntake(t.item);
    if (writable) {
      if (!request) out.push({ id: "status", label: "Ubah status…", keys: ["S"], level: "status", keywords: "pindahkan" });
      out.push(
        { id: "assign", label: "Tugaskan ke…", keys: ["A"], level: "assign", keywords: "assignee anggota" },
        { id: "assign-me", label: "Tugaskan ke saya", keys: ["I"], keywords: "assignee" },
        { id: "priority", label: "Ubah prioritas…", keys: ["P"], level: "priority" },
        { id: "labels", label: "Ubah label…", keys: ["L"], level: "labels" },
      );
      if (ctx.fase2 && !request) out.push({ id: "cycle", label: "Pindah ke siklus…", level: "cycle", keywords: "sprint" });
    }
    out.push({ id: "copy-link", label: "Salin tautan task", keywords: "link url" });
    if (writable) {
      if (ctx.fase2 && !request && taskArchiveBlockReason(t) === null) out.push({ id: "archive", label: "Arsipkan task" });
      out.push({ id: "delete", label: "Hapus task", danger: true });
    }
  }
  if (ctx.projectKey) {
    // An archived project has no quick add (N there would only close the open panel).
    if (!ctx.projectArchived) out.push({ id: "new-task", label: "Buat task baru", keys: ["N"], keywords: "tambah" });
    if (ctx.fase3 && !ctx.projectArchived) out.push({ id: "new-page", label: "Halaman baru", keywords: "tambah buat wiki dokumen catatan" });
    // "Ke {layout}" for each layout that exists so far (R15), in §5.1 order.
    for (const l of ENABLED_LAYOUTS) {
      const m = LAYOUT_META[l];
      out.push({ id: m.command, label: `Ke ${m.label}`, keys: ["G", m.chordKey.toUpperCase()], keywords: m.keywords });
    }
    if (ctx.fase2) {
      out.push(
        { id: "go-cycles", label: "Ke Siklus", keys: ["G", "C"], keywords: "sprint" },
        { id: "go-modules", label: "Ke Modul", keys: ["G", "M"] },
        { id: "go-intake", label: "Ke Intake", keys: ["G", "T"], keywords: "permintaan" },
      );
    }
    if (ctx.fase3) out.push({ id: "go-pages", label: "Ke Halaman", keys: ["G", "H"], keywords: "pages wiki dokumen catatan" });
    if (ctx.fase2) {
      out.push(
        { id: "go-analytics", label: "Ke Analitik", keys: ["G", "R"], keywords: "laporan statistik grafik" },
        { id: "go-archive", label: "Ke Arsip", keys: ["G", "A"] },
      );
    }
  }
  // Outside a project the same command (and G lalu R) goes to the page of every project.
  if (!ctx.projectKey) out.push({ id: "go-analytics", label: "Ke Analitik semua proyek", keys: ["G", "R"], keywords: "laporan statistik grafik" });
  out.push({ id: "go-inbox", label: "Buka Inbox", keys: ["G", "I"], keywords: "notifikasi" });
  out.push({ id: "go-docs", label: "Dokumentasi API", keywords: "token webhook openapi developer curl" });
  out.push({ id: "theme", label: "Ganti tema", level: "theme", keywords: "terang gelap sistem mode" });
  if (ctx.shortcutsHelp) out.push({ id: "shortcuts", label: "Pintasan keyboard", keys: ["?"], keywords: "bantuan shortcut" });
  return out;
}

/**
 * With "Pintasan satu tombol" off the single keys do nothing, so their hints go,
 * "?" of "Pintasan keyboard" included (the row itself still opens the overlay).
 */
export function hideShortcutHints(commands: CommandSpec[]): CommandSpec[] {
  return commands.map((c) => (c.keys ? { ...c, keys: undefined } : c));
}

/** "G lalu B" / "N" for a shortcut hint. */
export function keysText(keys: string[]): string {
  return keys.join(" lalu ");
}

/** The route a navigation command goes to, for the project `key` ("" outside a project). */
export function commandHref(id: CommandId, key: string): string | null {
  const base = `/p/${encodeURIComponent(key)}`;
  const layout = layoutOfCommand(id);
  if (layout) return `${base}?view=${layout}`;
  switch (id) {
    case "go-cycles":
      return `${base}/cycles`;
    case "go-modules":
      return `${base}/modules`;
    case "go-intake":
      return `${base}/intake`;
    case "go-pages":
      return `${base}/pages`;
    case "go-analytics":
      return key ? `${base}/analytics` : "/analytics";
    case "go-archive":
      return `${base}/archive`;
    case "go-inbox":
      return "/inbox";
    case "go-docs":
      return "/docs/api";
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
