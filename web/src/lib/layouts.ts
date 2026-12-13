// The task tab's layouts (spec §5.1, G2): URL values, labels, icons, the "G lalu …" keys and palette words.
// One registry: the switcher, the palette ("Ke …"), the chords and the "?" overlay all read it, and a layout
// is offered only once it is in ENABLED_LAYOUTS (plan R15: each layout task enables its own).

import { CalendarDays, GanttChartSquare, List, SquareKanban, Table2, type LucideIcon } from "lucide-react";
import type { CommandId } from "@/components/palette/commands";

export type Layout = "board" | "list" | "spreadsheet" | "calendar" | "gantt";

/** URL values in the order of the switcher and the overlay (§5.1). */
export const LAYOUTS: readonly Layout[] = ["board", "list", "spreadsheet", "calendar", "gantt"];

export interface LayoutMeta {
  /** The UI word: Papan · Daftar · Tabel · Kalender · Gantt. */
  label: string;
  Icon: LucideIcon;
  /** The second key of "G lalu …". */
  chordKey: string;
  /** The palette command "Ke {label}". */
  command: CommandId;
  /** Extra words the palette finds it by. */
  keywords: string;
}

export const LAYOUT_META: Record<Layout, LayoutMeta> = {
  board: { label: "Papan", Icon: SquareKanban, chordKey: "b", command: "go-board", keywords: "board kanban" },
  list: { label: "Daftar", Icon: List, chordKey: "l", command: "go-list", keywords: "list baris" },
  spreadsheet: { label: "Tabel", Icon: Table2, chordKey: "s", command: "go-sheet", keywords: "spreadsheet sheet" },
  calendar: { label: "Kalender", Icon: CalendarDays, chordKey: "k", command: "go-calendar", keywords: "tenggat bulan calendar" },
  gantt: { label: "Gantt", Icon: GanttChartSquare, chordKey: "j", command: "go-gantt", keywords: "jadwal timeline linimasa" },
};

/**
 * The layouts that exist so far (R15), in the order of LAYOUTS. Enabling one = its value here + its branch in
 * the task page's `layouts` map (tsc fails without it, the map is keyed by EnabledLayout). A URL or saved view
 * asking for another one shows the default layout.
 */
export const ENABLED_LAYOUTS = ["board", "list", "spreadsheet", "calendar"] as const satisfies readonly Layout[];
export type EnabledLayout = (typeof ENABLED_LAYOUTS)[number];

export function isEnabledLayout(l: Layout): l is EnabledLayout {
  return (ENABLED_LAYOUTS as readonly Layout[]).includes(l);
}

declare global {
  interface Window {
    /** E2E only (`next dev`): the switcher offers these layouts, to measure the toolbar with all five. */
    __pmOfferedLayouts?: Layout[];
  }
}

/** What the switcher offers: the enabled layouts. The override is compiled out of the production build. */
export function offeredLayouts(): readonly Layout[] {
  if (process.env.NODE_ENV === "development" && typeof window !== "undefined" && window.__pmOfferedLayouts) return window.__pmOfferedLayouts;
  return ENABLED_LAYOUTS;
}

/** Kalender's month (YYYY-MM) and Gantt's zoom (day|week|month): layout-only, never saved in a view or compared. */
export const CAL_PARAM = "cal";
export const GZ_PARAM = "gz";

export function isLayout(v: string | null): v is Layout {
  return v !== null && (LAYOUTS as readonly string[]).includes(v);
}

/** The layout a palette command opens, or null for any other command. */
export function layoutOfCommand(id: CommandId): Layout | null {
  return LAYOUTS.find((l) => LAYOUT_META[l].command === id) ?? null;
}
