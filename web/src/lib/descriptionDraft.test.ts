import { afterEach, describe, expect, test } from "vitest";
import { clearDraft, draftAgeText, loadDraft, saveDraft } from "./descriptionDraft";

const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "halo" }] }] };

afterEach(() => sessionStorage.clear());

describe("descriptionDraft", () => {
  test("saveDraft/loadDraft round trip keeps doc, rev and savedAt; clearDraft removes it", () => {
    saveDraft("i1", doc, 3, 1_000);
    expect(sessionStorage.getItem("pm-draft:desc:i1")).not.toBeNull();
    expect(loadDraft("i1")).toEqual({ doc, rev: 3, savedAt: 1_000 });
    expect(loadDraft("i2")).toBeNull();
    clearDraft("i1");
    expect(loadDraft("i1")).toBeNull();
  });

  test("a corrupt or foreign value loads as no draft", () => {
    sessionStorage.setItem("pm-draft:desc:i1", "{nope");
    expect(loadDraft("i1")).toBeNull();
    sessionStorage.setItem("pm-draft:desc:i1", JSON.stringify({ doc: 1 }));
    expect(loadDraft("i1")).toBeNull();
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
