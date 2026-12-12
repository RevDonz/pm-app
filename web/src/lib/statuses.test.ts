import { describe, expect, test } from "vitest";
import { CATEGORY_NAME } from "./filter";
import {
  CATEGORY_HELP,
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  deleteMoveText,
  isOpenCategory,
  moveIds,
  requiredBlock,
  withOrder,
  validMoveTargets,
} from "./statuses";
import type { Status, StatusCategory } from "./types";

const st = (id: string, category: StatusCategory, position: number, name = id): Status => ({ id, name, category, position, color: "#047857" });

const all: Status[] = [
  st("bl", "backlog", 0),
  st("todo", "unstarted", 1),
  st("prog", "started", 2),
  st("rev", "review", 3, "In Review"),
  st("aw", "awaiting_confirmation", 4),
  st("done", "done", 5),
  st("done2", "done", 6),
  st("can", "cancelled", 7),
];
const byId = (id: string) => all.find((s) => s.id === id)!;
const ids = (list: Status[]) => list.map((s) => s.id);

describe("category copy", () => {
  test("CATEGORY_LABEL is the unified list; CATEGORY_NAME === CATEGORY_LABEL", () => {
    // Spec §5.0.7: one list for the whole app (the api's statuses.CategoryLabel is the same).
    expect(CATEGORY_LABEL).toEqual({
      backlog: "Backlog",
      unstarted: "Belum dimulai",
      started: "Sedang dikerjakan",
      review: "Review",
      awaiting_confirmation: "Menunggu Konfirmasi",
      done: "Selesai",
      cancelled: "Dibatalkan",
    });
    expect(CATEGORY_NAME).toBe(CATEGORY_LABEL);
  });

  test("labels and one-line help for every category, in board order", () => {
    expect(CATEGORY_ORDER.map((c) => CATEGORY_LABEL[c])).toEqual([
      "Backlog",
      "Belum dimulai",
      "Sedang dikerjakan",
      "Review",
      "Menunggu Konfirmasi",
      "Selesai",
      "Dibatalkan",
    ]);
    expect(CATEGORY_HELP.awaiting_confirmation).toBe("Task di sini mengirim email konfirmasi ke pemohon.");
    expect(CATEGORY_HELP.backlog).toBe("Ide dan permintaan yang belum dijadwalkan.");
    expect(CATEGORY_HELP.unstarted).toBe("Siap dikerjakan, belum dimulai.");
    expect(CATEGORY_HELP.started).toBe("Sedang dikerjakan tim.");
    expect(CATEGORY_HELP.review).toBe("Menunggu dicek sebelum selesai.");
    expect(CATEGORY_HELP.done).toBe("Pekerjaan selesai.");
    expect(CATEGORY_HELP.cancelled).toBe("Tidak dikerjakan.");
  });

  test("open categories are backlog, unstarted, started and review (ruling F7)", () => {
    expect(CATEGORY_ORDER.filter(isOpenCategory)).toEqual(["backlog", "unstarted", "started", "review"]);
  });
});

describe("validMoveTargets", () => {
  test("validMoveTargets: same category, or both open; never itself", () => {
    expect(ids(validMoveTargets(all, byId("rev")))).toEqual(["bl", "todo", "prog"]);
    expect(ids(validMoveTargets(all, byId("bl")))).toEqual(["todo", "prog", "rev"]);
    expect(ids(validMoveTargets(all, byId("done")))).toEqual(["done2"]);
    expect(ids(validMoveTargets(all, byId("done2")))).toEqual(["done"]);
    // awaiting_confirmation is not open: only another awaiting status, and there is none.
    expect(validMoveTargets(all, byId("aw"))).toEqual([]);
    expect(validMoveTargets(all, byId("can"))).toEqual([]);
  });

  test("follows the board order, whatever order the list came in", () => {
    expect(ids(validMoveTargets([...all].reverse(), byId("rev")))).toEqual(["bl", "todo", "prog"]);
  });
});

describe("requiredBlock", () => {
  test("the last status of a required category cannot go (the api's status_required copy)", () => {
    expect(requiredBlock(all, byId("aw"))).toBe("Proyek harus punya minimal satu status Menunggu Konfirmasi.");
    expect(requiredBlock(all, byId("can"))).toBe("Proyek harus punya minimal satu status Dibatalkan.");
    expect(requiredBlock(all, byId("done"))).toBeNull();
    expect(requiredBlock(all, byId("bl"))).toBeNull(); // backlog and review are optional
    expect(requiredBlock(all, byId("rev"))).toBeNull();
  });
});

describe("deleteMoveText", () => {
  test("mentions the archive only when it holds some", () => {
    expect(deleteMoveText(12, 3)).toBe("12 task (termasuk 3 di arsip) akan dipindah ke:");
    expect(deleteMoveText(1, 0)).toBe("1 task akan dipindah ke:");
  });
});

describe("ordering", () => {
  test("moveIds moves one id to an index, like arrayMove", () => {
    expect(moveIds(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveIds(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveIds(["a", "b"], "x", 0)).toEqual(["a", "b"]);
    expect(moveIds(["a", "b"], "b", 5)).toEqual(["a", "b"]);
  });

  test("withOrder rewrites positions 0..n-1 in the given order and keeps unknown ids last", () => {
    const out = withOrder(all, ["can", "bl"]);
    expect(ids(out).slice(0, 2)).toEqual(["can", "bl"]);
    expect(out.map((s) => s.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(ids(out).slice(2)).toEqual(["todo", "prog", "rev", "aw", "done", "done2"]);
  });
});
