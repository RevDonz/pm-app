// The Tabel's columns (spec §5.2): what each one is called, sorts by and whether its cells can be edited,
// plus the user's choice of columns as stored on this device (useSheetColumns, plan R16).

import type { ListSort } from "@/components/list/ListView";
import type { ViewSortKey } from "@/lib/views";

export type SheetColumnId =
  | "key"
  | "title"
  | "status"
  | "priority"
  | "type"
  | "assignees"
  | "labels"
  | "start"
  | "due"
  | "estimate"
  | "cycle"
  | "modules"
  | "parent"
  | "attachments"
  | "created_at"
  | "updated_at";

export interface SheetColumn {
  id: SheetColumnId;
  label: string;
  /** The `sort=` key its header writes; without one the header is plain text. */
  sortKey?: ViewSortKey;
  editable: boolean;
}

/** In the table's order. */
export const SHEET_COLUMNS: readonly SheetColumn[] = [
  { id: "key", label: "Kode", sortKey: "key", editable: false },
  { id: "title", label: "Judul", sortKey: "title", editable: true },
  { id: "status", label: "Status", sortKey: "status", editable: true },
  { id: "priority", label: "Prioritas", sortKey: "priority", editable: true },
  { id: "type", label: "Tipe", editable: true },
  { id: "assignees", label: "Penerima tugas", sortKey: "assignees", editable: true },
  { id: "labels", label: "Label", editable: true },
  { id: "start", label: "Tanggal mulai", sortKey: "start", editable: true },
  { id: "due", label: "Tenggat", sortKey: "due", editable: true },
  { id: "estimate", label: "Estimasi", sortKey: "estimate", editable: true },
  { id: "cycle", label: "Siklus", editable: true },
  { id: "modules", label: "Modul", editable: true },
  { id: "parent", label: "Induk", editable: false },
  { id: "attachments", label: "Lampiran", editable: false },
  { id: "created_at", label: "Dibuat", sortKey: "created_at", editable: false },
  { id: "updated_at", label: "Diperbarui", sortKey: "updated_at", editable: false },
];

export const SHEET_COLUMN = Object.fromEntries(SHEET_COLUMNS.map((c) => [c.id, c])) as Record<SheetColumnId, SheetColumn>;

export const DEFAULT_SHEET_COLUMNS: SheetColumnId[] = ["key", "title", "status", "priority", "assignees", "due", "estimate"];

/** Always shown, first and (Judul from 768 px) frozen: a row without them says nothing. */
export const FIXED_SHEET_COLUMNS: readonly SheetColumnId[] = ["key", "title"];

/** `ids` as the table shows them: known columns once, in the table's order, Kode and Judul always among them. */
export function normalizeSheetColumns(ids: readonly unknown[]): SheetColumnId[] {
  const want = new Set<unknown>([...FIXED_SHEET_COLUMNS, ...ids]);
  return SHEET_COLUMNS.filter((c) => want.has(c.id)).map((c) => c.id);
}

/** localStorage key of one user's columns in one project (R16). */
export function sheetColumnsKey(userId: string, projectId: string): string {
  return `pm-sheet-cols:${userId}:${projectId}`;
}

/** The stored choice; anything that is not a JSON array means the defaults, ids this build does not know are dropped. */
export function readSheetColumns(raw: string | null): SheetColumnId[] {
  if (raw !== null) {
    try {
      const ids: unknown = JSON.parse(raw);
      if (Array.isArray(ids)) return normalizeSheetColumns(ids);
    } catch {
      // Truncated or foreign text: the defaults.
    }
  }
  return [...DEFAULT_SHEET_COLUMNS];
}

/** A header click: ascending → descending → the board's order; another column starts ascending. */
export function nextHeaderSort(current: ListSort, key: ViewSortKey): ListSort {
  if (current?.key !== key) return { key, dir: "asc" };
  return current.dir === "asc" ? { key, dir: "desc" } : null;
}

/** Kode and Judul take their width from the sheet's CSS variables (they change with the screen); the rest is fixed, in px. */
const WIDTH: Record<Exclude<SheetColumnId, "key" | "title">, number> = {
  status: 168,
  priority: 128,
  type: 112,
  assignees: 168,
  labels: 240,
  start: 152,
  due: 120,
  estimate: 120,
  cycle: 168,
  modules: 176,
  parent: 112,
  attachments: 112,
  created_at: 136,
  updated_at: 144,
};

/** The rows' grid-template-columns and the narrowest the table gets; Judul takes whatever room is left. */
export function sheetTemplate(columns: readonly SheetColumnId[]): { template: string; minWidth: string } {
  const widths = columns.filter((id) => id !== "key" && id !== "title").map((id) => WIDTH[id as keyof typeof WIDTH]);
  return {
    template: ["var(--sheet-key)", "minmax(var(--sheet-title), 1fr)", ...widths.map((w) => `${w}px`)].join(" "),
    minWidth: `calc(var(--sheet-key) + var(--sheet-title) + ${widths.reduce((a, b) => a + b, 0)}px)`,
  };
}
