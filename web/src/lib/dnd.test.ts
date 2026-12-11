import { describe, expect, it } from "vitest";
import { columnDropId, dropTarget, gapIndex } from "./dnd";

// To Do: a b c    Doing: x y    Empty: (none)
const columns = new Map<string, string[]>([
  ["todo", ["a", "b", "c"]],
  ["doing", ["x", "y"]],
  ["empty", []],
]);
const statusOf = (id: string) => [...columns].find(([, ids]) => ids.includes(id))?.[0];
const t = (activeId: string, overId: string, below = false) => dropTarget({ activeId, overId, below, columns, statusOf });

describe("dropTarget", () => {
  it("dropping on a column appends to it (excluding the dragged card)", () => {
    expect(t("a", columnDropId("doing"))).toEqual({ statusId: "doing", index: 2 });
    expect(t("a", columnDropId("empty"))).toEqual({ statusId: "empty", index: 0 });
    expect(t("a", columnDropId("todo"))).toEqual({ statusId: "todo", index: 2 });
  });

  it("cross-column: before or after the card under the pointer", () => {
    expect(t("a", "x", false)).toEqual({ statusId: "doing", index: 0 });
    expect(t("a", "x", true)).toEqual({ statusId: "doing", index: 1 });
    expect(t("a", "y", true)).toEqual({ statusId: "doing", index: 2 });
  });

  it("same column: index is where the card ends up once it is lifted out", () => {
    // moving down onto c: ends after c, i.e. index 2 of [b, c]
    expect(t("a", "c")).toEqual({ statusId: "todo", index: 2 });
    expect(t("a", "b")).toEqual({ statusId: "todo", index: 1 });
    // moving up onto a: ends before a
    expect(t("c", "a")).toEqual({ statusId: "todo", index: 0 });
    expect(t("c", "b")).toEqual({ statusId: "todo", index: 1 });
  });

  it("over itself is its own place (a no-op for the caller)", () => {
    expect(t("b", "b")).toEqual({ statusId: "todo", index: 1 });
  });

  it("unknown targets resolve to null", () => {
    expect(t("a", "nope")).toBeNull();
    expect(t("ghost", "x")).toBeNull();
  });
});

describe("a drop in the gap between cards", () => {
  // Three cards 80 px tall with 8 px gaps: 0–80, 88–168, 176–256.
  const rects = [
    { top: 0, height: 80 },
    { top: 88, height: 80 },
    { top: 176, height: 80 },
  ];

  it("gapIndex counts the cards whose centre is above the pointer (the gap of the closest card centres)", () => {
    expect(gapIndex(rects, 84)).toBe(1); // between the first and the second
    expect(gapIndex(rects, 172)).toBe(2); // between the second and the third
    expect(gapIndex(rects, 130)).toBe(2); // the closest centres are 128 and 216
    expect(gapIndex(rects, 2)).toBe(0);
  });

  it("gapIndex is 0 above the first card, null below the last one or with no cards", () => {
    expect(gapIndex(rects, 300)).toBeNull();
    expect(gapIndex(rects, -10)).toBe(0); // the band above the first card inside the card list
    expect(gapIndex([{ top: 100, height: 80 }], 40)).toBe(0);
    expect(gapIndex([], 10)).toBeNull();
    // Order of the rects does not matter.
    expect(gapIndex([rects[2], rects[0], rects[1]], 84)).toBe(1);
  });

  it("dropTarget over a column with a gap lands at the gap, not at the end", () => {
    const over = columnDropId("todo");
    expect(dropTarget({ activeId: "x", overId: over, below: false, columns, statusOf, gap: 1 })).toEqual({ statusId: "todo", index: 1 });
    // Without a gap (the empty area under the cards) it still appends.
    expect(dropTarget({ activeId: "x", overId: over, below: false, columns, statusOf })).toEqual({ statusId: "todo", index: 3 });
    // The gap never goes past the end.
    expect(dropTarget({ activeId: "a", overId: over, below: false, columns, statusOf, gap: 9 })).toEqual({ statusId: "todo", index: 2 });
  });
});
