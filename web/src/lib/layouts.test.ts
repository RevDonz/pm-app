import { CalendarDays, GanttChartSquare, List, SquareKanban, Table2 } from "lucide-react";
import { expect, test } from "vitest";
import { CAL_PARAM, ENABLED_LAYOUTS, GZ_PARAM, isLayout, LAYOUT_META, LAYOUTS } from "./layouts";

test("the five layouts in §5.1 order, with label, icon, G key, command and palette keywords", () => {
  expect(LAYOUTS).toEqual(["board", "list", "spreadsheet", "calendar", "gantt"]);
  expect(LAYOUTS.map((l) => [LAYOUT_META[l].label, LAYOUT_META[l].Icon, LAYOUT_META[l].chordKey, LAYOUT_META[l].command, LAYOUT_META[l].keywords])).toEqual([
    ["Papan", SquareKanban, "b", "go-board", "board kanban"],
    ["Daftar", List, "l", "go-list", "list baris"],
    ["Tabel", Table2, "s", "go-sheet", "spreadsheet sheet"],
    ["Kalender", CalendarDays, "k", "go-calendar", "tenggat bulan calendar"],
    ["Gantt", GanttChartSquare, "j", "go-gantt", "jadwal timeline linimasa"],
  ]);
});

test("only Papan and Daftar are enabled until their layouts land (R15); cal= and gz= are the layout params", () => {
  expect(ENABLED_LAYOUTS).toEqual(["board", "list"]);
  expect(CAL_PARAM).toBe("cal");
  expect(GZ_PARAM).toBe("gz");
});

test("isLayout accepts exactly the five values", () => {
  for (const l of LAYOUTS) expect(isLayout(l)).toBe(true);
  for (const v of [null, "", "timeline", "Board", "sheet", "kanban"]) expect(isLayout(v)).toBe(false);
});
