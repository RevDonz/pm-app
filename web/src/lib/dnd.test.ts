import { describe, expect, it } from "vitest";
import { columnDropId, dropTarget } from "./dnd";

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
