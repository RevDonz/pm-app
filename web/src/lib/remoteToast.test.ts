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

  test("null for every other type", () => {
    for (const t of ["intake.created", "intake.updated", "intake.deleted", "relation.created", "attachment.created", "status.updated", "cycle.updated", "module.deleted", "view.created", "label.created", "project.updated", "activity.created"]) {
      expect(remoteToastText(ev(t), "Ani", "T-3"), t).toBeNull();
    }
  });
});
