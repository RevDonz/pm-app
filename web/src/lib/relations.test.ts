import { describe, expect, test } from "vitest";
import type { Item, Relation } from "./types";
import { ADD_FAILED, GROUP_LABEL, REMOVE_FAILED, RELATION_GROUPS, addRelationPatch, groupRelations, relationRowText, removeRelationPatch } from "./relations";
import type { SyncState } from "./sync/ProjectSync";

function item(id: string, over: Partial<Item> = {}): Item {
  return {
    id, project_id: "p1", number: Number(id.replace(/\D/g, "")) || 1, key: `T-${id.replace(/\D/g, "") || 1}`, type: "task", title: `Judul ${id}`,
    status_id: "s-todo", priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u",
    requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

function rel(id: string, kind: Relation["kind"], from: string, to: string, at = "2026-12-10T00:00:00Z"): Relation {
  return { id, project_id: "p1", kind, from_item_id: from, to_item_id: to, created_at: at };
}

describe("groupRelations", () => {
  test("groupRelations: blocked_by is the reverse of blocks; relates_to appears on both sides; empty groups omitted", () => {
    const items = new Map(["i1", "i2", "i3", "i4"].map((id) => [id, item(id)]));
    const relations = [
      rel("r1", "blocks", "i1", "i2"), // i1 blocks i2
      rel("r2", "relates_to", "i1", "i3"), // stored once, smaller id first
      rel("r3", "duplicate_of", "i4", "i1"), // i4 is a duplicate of i1
      rel("r4", "blocks", "i3", "i4"), // touches neither side of i1
    ];

    const g1 = groupRelations("i1", relations, items);
    expect(Object.keys(g1)).toEqual(["blocks", "hasDuplicates", "relatesTo"]);
    expect(g1.blocks!.map((e) => e.other?.key)).toEqual(["T-2"]);
    expect(g1.relatesTo!.map((e) => e.otherId)).toEqual(["i3"]);
    expect(g1.hasDuplicates!.map((e) => e.otherId)).toEqual(["i4"]);
    expect(g1.blockedBy).toBeUndefined();
    expect(g1.duplicateOf).toBeUndefined();

    // The other side of the same rows.
    const g2 = groupRelations("i2", relations, items);
    expect(Object.keys(g2)).toEqual(["blockedBy"]);
    expect(g2.blockedBy![0]).toMatchObject({ otherId: "i1", relation: { id: "r1" } });
    const g3 = groupRelations("i3", relations, items);
    expect(g3.relatesTo!.map((e) => e.otherId)).toEqual(["i1"]);
    expect(g3.blocks!.map((e) => e.otherId)).toEqual(["i4"]);
    const g4 = groupRelations("i4", relations, items);
    expect(g4.duplicateOf!.map((e) => e.otherId)).toEqual(["i1"]);
    expect(g4.blockedBy!.map((e) => e.otherId)).toEqual(["i3"]);

    // No relation at all: nothing.
    expect(groupRelations("i9", relations, items)).toEqual({});
  });

  test("an end that is not resolved yet is still listed (other undefined); rows come oldest first", () => {
    const items = new Map([["i1", item("i1")]]);
    const g = groupRelations(
      "i1",
      new Map([
        ["b", rel("b", "relates_to", "i1", "i7", "2026-12-10T02:00:00Z")],
        ["a", rel("a", "relates_to", "i1", "i6", "2026-12-10T01:00:00+07:00")],
      ]).values(),
      items,
    );
    expect(g.relatesTo!.map((e) => [e.relation.id, e.other])).toEqual([
      ["a", undefined],
      ["b", undefined],
    ]);
  });

  test("the group labels, in the spec's order", () => {
    expect(RELATION_GROUPS.map((k) => GROUP_LABEL[k])).toEqual(["Memblokir", "Diblokir oleh", "Duplikat dari", "Punya duplikat", "Terkait"]);
  });
});

describe("relationRowText", () => {
  test("a declined intake duplicate reads 'Punya duplikat: T-9 (ditolak di Intake)'", () => {
    const declined = item("i9", { intake_state: "declined" });
    const items = new Map([
      ["i1", item("i1")],
      ["i9", declined],
    ]);
    const g = groupRelations("i1", [rel("r1", "duplicate_of", "i9", "i1")], items);
    expect(g.hasDuplicates![0].declinedIntake).toBe(true);
    expect(relationRowText("hasDuplicates", g.hasDuplicates![0])).toBe("Punya duplikat: T-9 (ditolak di Intake)");
  });

  test("an archived end says (arsip); a plain one is just the key; an unresolved one has no key yet", () => {
    const items = new Map([
      ["i1", item("i1")],
      ["i2", item("i2", { archived_at: "2026-12-11T00:00:00Z" })],
      ["i3", item("i3")],
    ]);
    const g = groupRelations("i1", [rel("r1", "blocks", "i2", "i1"), rel("r2", "blocks", "i1", "i3"), rel("r3", "relates_to", "i1", "i8")], items);
    expect(relationRowText("blockedBy", g.blockedBy![0])).toBe("Diblokir oleh: T-2 (arsip)");
    expect(relationRowText("blocks", g.blocks![0])).toBe("Memblokir: T-3");
    expect(relationRowText("relatesTo", g.relatesTo![0])).toBe("Terkait: task lain");
  });
});

describe("optimistic patches", () => {
  const base = () => ({ relations: new Map([["r1", rel("r1", "blocks", "i1", "i2")]]) }) as unknown as SyncState;

  test("adding stores the relation as the api would (blocked_by reversed, relates_to smaller id first)", () => {
    const at = "2026-12-11T00:00:00Z";
    let st = addRelationPatch({ tempId: "tmp-1", projectId: "p1", itemId: "i5", otherId: "i3", kind: "blocked_by", at })(base());
    expect(st.relations.get("tmp-1")).toMatchObject({ kind: "blocks", from_item_id: "i3", to_item_id: "i5" });
    st = addRelationPatch({ tempId: "tmp-2", projectId: "p1", itemId: "i5", otherId: "i3", kind: "relates_to", at })(base());
    expect(st.relations.get("tmp-2")).toMatchObject({ kind: "relates_to", from_item_id: "i3", to_item_id: "i5" });
    st = addRelationPatch({ tempId: "tmp-3", projectId: "p1", itemId: "i5", otherId: "i3", kind: "duplicate_of", at })(base());
    expect(st.relations.get("tmp-3")).toMatchObject({ kind: "duplicate_of", from_item_id: "i5", to_item_id: "i3" });
    // The state it was given is untouched.
    expect(base().relations.size).toBe(1);
  });

  test("removing hides the relation; an unknown id changes nothing", () => {
    const b = base();
    expect(removeRelationPatch("r1")(b).relations.size).toBe(0);
    expect(removeRelationPatch("nope")(b)).toBe(b);
  });
});

test("relation failure copy: two sentences, both with a period, the same shape for add and remove", () => {
  expect(ADD_FAILED).toBe("Gagal menambah relasi. Coba lagi.");
  expect(REMOVE_FAILED).toBe("Gagal menghapus relasi. Coba lagi.");
});
