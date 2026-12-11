import { afterEach, describe, expect, test } from "vitest";
import { _resetDescriptionCacheForTests, getCachedDescription, setCachedDescription } from "./descriptionCache";

const doc = (t: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });

afterEach(() => _resetDescriptionCacheForTests());

describe("descriptionCache", () => {
  test("descriptionCache: hit only for the same item and rev", () => {
    expect(getCachedDescription("i1", 1)).toBeUndefined();
    setCachedDescription("i1", 1, doc("a"));
    expect(getCachedDescription("i1", 1)).toEqual(doc("a"));
    expect(getCachedDescription("i1", 2)).toBeUndefined();
    expect(getCachedDescription("i2", 1)).toBeUndefined();
  });

  test("an empty description is a hit with null, not a miss", () => {
    setCachedDescription("i1", 3, null);
    expect(getCachedDescription("i1", 3)).toBeNull();
  });

  test("a newer rev replaces the older one; an older rev never replaces a newer one", () => {
    setCachedDescription("i1", 1, doc("a"));
    setCachedDescription("i1", 2, doc("b"));
    expect(getCachedDescription("i1", 1)).toBeUndefined();
    expect(getCachedDescription("i1", 2)).toEqual(doc("b"));
    setCachedDescription("i1", 1, doc("a"));
    expect(getCachedDescription("i1", 2)).toEqual(doc("b"));
  });

  test("the cache is bounded: the least recently used item goes first", () => {
    for (let i = 0; i < 205; i++) setCachedDescription(`i${i}`, 1, doc(String(i)));
    expect(getCachedDescription("i0", 1)).toBeUndefined();
    expect(getCachedDescription("i204", 1)).toEqual(doc("204"));
  });
});
