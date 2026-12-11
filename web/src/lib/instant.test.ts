import { expect, test } from "vitest";
import { compareInstant, instantOf } from "./instant";

test("instantOf: the same instant in UTC and in WIB is equal; microseconds are kept", () => {
  expect(instantOf("2026-12-11T06:40:46.511Z")).toBe(instantOf("2026-12-11T13:40:46.511+07:00"));
  expect(instantOf("2026-12-11T13:40:46.51123+07:00")).toBeGreaterThan(instantOf("2026-12-11T13:40:46.51122+07:00"));
  expect(instantOf("2026-12-11T13:40:46.51123+07:00")).toBeGreaterThan(instantOf("2026-12-11T06:40:46.511Z"));
  expect(instantOf("2026-12-11T13:40:46+07:00")).toBe(Date.parse("2026-12-11T06:40:46Z"));
  expect(instantOf("not a date")).toBeNaN();
});

test("compareInstant: orders mixed 'Z' and '+07:00' stamps by time, not by text", () => {
  // As strings "2026-12-11T07…Z" < "2026-12-11T13…+07:00", yet the Z stamp is 1 s later.
  const utcLater = "2026-12-11T06:40:47.000Z";
  const wibEarlier = "2026-12-11T13:40:46.51123+07:00";
  expect(utcLater < wibEarlier).toBe(true);
  expect(compareInstant(utcLater, wibEarlier)).toBeGreaterThan(0);
  expect(compareInstant(wibEarlier, utcLater)).toBeLessThan(0);
  expect(compareInstant("2026-12-11T06:40:46.511Z", "2026-12-11T13:40:46.511+07:00")).toBe(0);
});

test("compareInstant: a stamp that does not parse sorts before every real one, and ties with another such stamp", () => {
  expect(compareInstant("bukan tanggal", "2026-12-11T06:40:47.000Z")).toBeLessThan(0);
  expect(compareInstant("2026-12-11T06:40:47.000Z", "bukan tanggal")).toBeGreaterThan(0);
  expect(compareInstant("b", "a")).toBe(0);
  expect(compareInstant("", "")).toBe(0);
  // A total order: sorting never depends on where the bad stamp started.
  const sorted = ["2026-12-11T06:40:47.000Z", "x", "2026-12-11T06:40:46.000Z"].sort(compareInstant);
  expect(sorted).toEqual(["x", "2026-12-11T06:40:46.000Z", "2026-12-11T06:40:47.000Z"]);
});
