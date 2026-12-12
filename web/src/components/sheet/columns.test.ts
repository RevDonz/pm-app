import { expect, test } from "vitest";
import { VIEW_SORT_KEYS } from "@/lib/views";
import { DEFAULT_SHEET_COLUMNS, nextHeaderSort, readSheetColumns, SHEET_COLUMNS, sheetColumnsKey } from "./columns";

test("columns: defaults and labels of spec §5.2", () => {
  expect(SHEET_COLUMNS.map((c) => [c.id, c.label, c.sortKey, c.editable])).toEqual([
    ["key", "Kode", "key", false],
    ["title", "Judul", "title", true],
    ["status", "Status", "status", true],
    ["priority", "Prioritas", "priority", true],
    ["type", "Tipe", undefined, true],
    ["assignees", "Penerima tugas", "assignees", true],
    ["labels", "Label", undefined, true],
    ["start", "Tanggal mulai", "start", true],
    ["due", "Tenggat", "due", true],
    ["estimate", "Estimasi", "estimate", true],
    ["cycle", "Siklus", undefined, true],
    ["modules", "Modul", undefined, true],
    ["parent", "Induk", undefined, false],
    ["attachments", "Lampiran", undefined, false],
    ["created_at", "Dibuat", "created_at", false],
    ["updated_at", "Diperbarui", "updated_at", false],
  ]);
  expect(DEFAULT_SHEET_COLUMNS).toEqual(["key", "title", "status", "priority", "assignees", "due", "estimate"]);
  // Every sort a saved view can hold has a header to show and change it.
  expect(new Set(SHEET_COLUMNS.flatMap((c) => c.sortKey ?? []))).toEqual(new Set(VIEW_SORT_KEYS));
  expect(sheetColumnsKey("u1", "p1")).toBe("pm-sheet-cols:u1:p1");
});

test("readSheetColumns: corrupt JSON, unknown ids and a missing Kode fall back safely", () => {
  for (const raw of [null, "", "{", '["key","tit', "null", "7", '"key"', "{}", '{"key":true}']) expect(readSheetColumns(raw), String(raw)).toEqual(DEFAULT_SHEET_COLUMNS);
  // A column of a later release, a wrong type and a duplicate are dropped.
  expect(readSheetColumns('["key","title","due","story_map",5,null,"due"]')).toEqual(["key", "title", "due"]);
  // Kode and Judul are always there, first; the rest is in the table's order whatever was stored.
  expect(readSheetColumns('["estimate","status"]')).toEqual(["key", "title", "status", "estimate"]);
  expect(readSheetColumns("[]")).toEqual(["key", "title"]);
  expect(readSheetColumns('["constructor","__proto__"]')).toEqual(["key", "title"]);
});

test("nextHeaderSort: asc → desc → board order", () => {
  const asc = nextHeaderSort(null, "due");
  expect(asc).toEqual({ key: "due", dir: "asc" });
  const desc = nextHeaderSort(asc, "due");
  expect(desc).toEqual({ key: "due", dir: "desc" });
  expect(nextHeaderSort(desc, "due")).toBeNull();
  // Another column starts over, ascending.
  expect(nextHeaderSort(desc, "title")).toEqual({ key: "title", dir: "asc" });
});
