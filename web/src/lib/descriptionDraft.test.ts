import { afterEach, describe, expect, test } from "vitest";
import { clearAllDrafts, clearDraft, draftAgeText, loadDraft, saveDraft } from "./descriptionDraft";

const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "halo" }] }] };

afterEach(() => sessionStorage.clear());

describe("descriptionDraft", () => {
  test("saveDraft/loadDraft round trip keeps doc, rev and savedAt; clearDraft removes it", () => {
    saveDraft("i1", "u1", doc, 3, 1_000);
    expect(sessionStorage.getItem("pm-draft:desc:u1:i1")).not.toBeNull();
    expect(loadDraft("i1", "u1")).toEqual({ userId: "u1", doc, rev: 3, savedAt: 1_000 });
    expect(loadDraft("i2", "u1")).toBeNull();
    clearDraft("i1", "u1");
    expect(loadDraft("i1", "u1")).toBeNull();
  });

  test("a corrupt or foreign value loads as no draft", () => {
    const k = "pm-draft:desc:u1:i1";
    sessionStorage.setItem(k, "{nope");
    expect(loadDraft("i1", "u1")).toBeNull();
    sessionStorage.setItem(k, JSON.stringify({ doc: 1 }));
    expect(loadDraft("i1", "u1")).toBeNull();
  });

  test("a stored doc that is not a ProseMirror doc loads as no draft", () => {
    const k = "pm-draft:desc:u1:i1";
    for (const bad of ["x", 7, [], { type: "paragraph" }, {}, null]) {
      sessionStorage.setItem(k, JSON.stringify({ userId: "u1", doc: bad, rev: 1, savedAt: 1 }));
      expect(loadDraft("i1", "u1")).toBeNull();
    }
  });

  test("another user's draft is never loaded, even under a forged key", () => {
    saveDraft("i1", "u1", doc, 1);
    expect(loadDraft("i1", "u2")).toBeNull();
    sessionStorage.setItem("pm-draft:desc:u2:i1", sessionStorage.getItem("pm-draft:desc:u1:i1")!);
    expect(loadDraft("i1", "u2")).toBeNull();
  });

  test("clearAllDrafts removes every user's drafts and nothing else", () => {
    saveDraft("i1", "u1", doc, 1);
    saveDraft("i2", "u2", doc, 1);
    sessionStorage.setItem("other", "keep");
    clearAllDrafts();
    expect(loadDraft("i1", "u1")).toBeNull();
    expect(loadDraft("i2", "u2")).toBeNull();
    expect(sessionStorage.getItem("other")).toBe("keep");
  });

  test("draftAgeText: 10 minutes → '10 menit lalu', 30 s → 'baru saja', 3 h → '3 jam lalu'", () => {
    const now = 10_000_000_000;
    expect(draftAgeText(now - 10 * 60_000, now)).toBe("10 menit lalu");
    expect(draftAgeText(now - 30_000, now)).toBe("baru saja");
    expect(draftAgeText(now - 3 * 3_600_000, now)).toBe("3 jam lalu");
    expect(draftAgeText(now - 2 * 86_400_000, now)).toBe("2 hari lalu");
    expect(draftAgeText(now + 5_000, now)).toBe("baru saja");
  });
});
