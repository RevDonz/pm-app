import { describe, expect, test } from "vitest";
import type { SyncEvent } from "@/lib/sync/ProjectSync";
import { remoteToastText } from "./remoteToast";

const ev = (type: string, payload: unknown = {}, over: Partial<SyncEvent> = {}): SyncEvent => ({
  seq: 1,
  type,
  entity_id: "i1",
  version: 2,
  client_mutation_id: null,
  actor_user_id: "u-ani",
  payload,
  ...over,
});

describe("remoteToastText", () => {
  test("remoteToastText: null for reason archived and for a system actor; 'Ani menambah T-3' for item.created", () => {
    expect(remoteToastText(ev("item.created"), "Ani", "T-3")).toBe("Ani menambah T-3");
    expect(remoteToastText(ev("item.deleted", { id: "i1", reason: "archived" }), "Ani", "T-3")).toBeNull();
    expect(remoteToastText(ev("item.updated", {}, { actor_user_id: null }), "Sistem", "T-3")).toBeNull();
    expect(remoteToastText(ev("item.deleted", { id: "i1", reason: "deleted" }, { actor_user_id: null }), "Sistem", "T-3")).toBeNull();
  });

  test("today's texts for item and comment events", () => {
    expect(remoteToastText(ev("item.created"), "Ani", undefined)).toBe("Ani menambah sebuah task");
    expect(remoteToastText(ev("item.updated"), "Ani", "T-3")).toBe("Ani mengubah T-3");
    expect(remoteToastText(ev("item.updated"), "Ani", undefined)).toBe("Ani mengubah sebuah task");
    expect(remoteToastText(ev("item.deleted", { id: "i1", reason: "deleted" }), "Ani", "T-3")).toBe("Ani menghapus sebuah task");
    expect(remoteToastText(ev("item.deleted", { id: "i1" }), "Ani", "T-3")).toBe("Ani menghapus sebuah task"); // no reason = deleted
    for (const t of ["comment.created", "comment.updated", "comment.deleted"]) {
      expect(remoteToastText(ev(t), "Ani", "T-3")).toBe("Ani berkomentar di T-3");
    }
  });

  test("remoteToastText: content-only page.updated → null; title change and page.created → the P31 texts", () => {
    const page = { id: "pg1", title: "Notulen rapat", version: 2 };
    expect(remoteToastText(ev("page.created", page), "Budi", undefined)).toBe('Budi membuat halaman "Notulen rapat".');
    expect(remoteToastText(ev("page.updated", { ...page, fields: ["title"] }), "Budi", undefined)).toBe('Budi mengubah judul halaman menjadi "Notulen rapat".');
    expect(remoteToastText(ev("page.updated", { ...page, fields: ["title", "parent", "order"] }), "Budi", undefined)).toBe('Budi mengubah judul halaman menjadi "Notulen rapat".');
    // A page without a title reads "Tanpa judul", as everywhere.
    expect(remoteToastText(ev("page.created", { ...page, title: "" }), "Budi", undefined)).toBe('Budi membuat halaman "Tanpa judul".');
    expect(remoteToastText(ev("page.updated", { ...page, title: "", fields: ["title"] }), "Budi", undefined)).toBe('Budi mengubah judul halaman menjadi "Tanpa judul".');
    // Content saves, moves, deletes and restores stay quiet (P30, P31); so does a system actor.
    for (const fields of [["content"], ["parent", "order"], ["order"], [], undefined]) {
      expect(remoteToastText(ev("page.updated", { ...page, fields }), "Budi", undefined), String(fields)).toBeNull();
    }
    expect(remoteToastText(ev("page.deleted", { id: "pg1" }), "Budi", undefined)).toBeNull();
    expect(remoteToastText(ev("page.restored", page), "Budi", undefined)).toBeNull();
    expect(remoteToastText(ev("page.created", page, { actor_user_id: null }), "Seseorang", undefined)).toBeNull();
  });

  test("null for every other type", () => {
    for (const t of ["intake.created", "intake.updated", "intake.deleted", "relation.created", "attachment.created", "status.updated", "cycle.updated", "module.deleted", "view.created", "label.created", "project.updated", "activity.created"]) {
      expect(remoteToastText(ev(t), "Ani", "T-3"), t).toBeNull();
    }
  });
});
