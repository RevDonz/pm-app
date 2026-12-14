import { afterEach, expect, test, vi } from "vitest";
import { defaultSections, PANEL_SECTIONS_KEY, readSectionChoices, saveSectionChoice, sectionFromHash } from "./panelSections";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

test("Aktivitas starts folded on every screen; the rest is open on a laptop, folded on a phone", () => {
  expect(defaultSections(false)).toEqual({ subtasks: true, relations: true, attachments: true, requester: true, comments: true, activity: false });
  expect(Object.values(defaultSections(true)).some(Boolean)).toBe(false);
});

test("a choice is kept per section; the others stay at their default", () => {
  expect(readSectionChoices()).toEqual({});
  saveSectionChoice("activity", true);
  saveSectionChoice("comments", false);
  expect(readSectionChoices()).toEqual({ activity: true, comments: false });
  expect(JSON.parse(localStorage.getItem(PANEL_SECTIONS_KEY)!)).toEqual({ activity: true, comments: false });
});

test("corrupt or foreign values are ignored, and the next choice overwrites them", () => {
  for (const raw of ["{not json", "null", "[true]", '"x"', "5"]) {
    localStorage.setItem(PANEL_SECTIONS_KEY, raw);
    expect(readSectionChoices()).toEqual({});
  }
  localStorage.setItem(PANEL_SECTIONS_KEY, '{"activity":"yes","comments":false,"bogus":true}');
  expect(readSectionChoices()).toEqual({ comments: false });
  localStorage.setItem(PANEL_SECTIONS_KEY, "{not json");
  saveSectionChoice("activity", true);
  expect(readSectionChoices()).toEqual({ activity: true });
});

test("storage unavailable: nothing throws and the choice lasts as long as the tab", () => {
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  expect(readSectionChoices()).toEqual({});
  saveSectionChoice("activity", true);
  expect(readSectionChoices()).toEqual({ activity: true });
  get.mockRestore();
  set.mockRestore();
  // Storage works again: the stored value takes over from the tab's memory.
  saveSectionChoice("activity", false);
  expect(readSectionChoices()).toEqual({ activity: false });
});

test("#komentar and #aktivitas name the section a link points into", () => {
  expect(sectionFromHash("#komentar")).toBe("comments");
  expect(sectionFromHash("#aktivitas")).toBe("activity");
  expect(sectionFromHash("")).toBeNull();
  expect(sectionFromHash("#constructor")).toBeNull();
});
