import { expect, test } from "vitest";
import type { Item } from "@/lib/types";
import { sortListRows } from "./ListView";

const item = (key: string, over: Partial<Item>): Item => ({ id: key, key, title: key, number: 1, status_id: "s", priority: "none", assignee_ids: [], due_date: null, ...over }) as Item;
const keys = (list: Item[]) => list.map((i) => i.key);
const by = (list: Item[], key: NonNullable<Parameters<typeof sortListRows>[1]>["key"], dir: "asc" | "desc" = "asc") =>
  keys(sortListRows([...list], { key, dir }, () => 0, () => ""));

test("sortListRows: start date and estimate, tasks without the value last in either direction", () => {
  const list = [item("A", { start_date: null, estimate_points: null }), item("B", { start_date: "2026-12-20", estimate_points: 5 }), item("C", { start_date: "2026-12-01", estimate_points: 2 })];
  expect(by(list, "start")).toEqual(["C", "B", "A"]);
  expect(by(list, "start", "desc")).toEqual(["B", "C", "A"]);
  expect(by(list, "estimate")).toEqual(["C", "B", "A"]);
  expect(by(list, "estimate", "desc")).toEqual(["B", "C", "A"]);
});

test("sortListRows: created and updated are ordered by the instant, not the text", () => {
  // 13:00+07:00 is 06:00Z: earlier than 07:00Z although its text sorts later.
  const list = [item("A", { created_at: "2026-12-11T13:00:00+07:00", updated_at: "2026-12-11T07:00:00Z" }), item("B", { created_at: "2026-12-11T07:00:00Z", updated_at: "2026-12-11T13:00:00+07:00" })];
  expect(by(list, "created_at")).toEqual(["A", "B"]);
  expect(by(list, "created_at", "desc")).toEqual(["B", "A"]);
  expect(by(list, "updated_at")).toEqual(["B", "A"]);
});
