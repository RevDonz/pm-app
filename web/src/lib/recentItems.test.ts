import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "./api";
import { pushRecent, RECENT_MAX, recentKeys, recentStorageKey, resolveRecent } from "./recentItems";
import type { LookupResult } from "./search";
import type { ItemFull } from "./types";

afterEach(() => localStorage.clear());

test("recentKeys stores keys only, at most 5, newest first; no title in localStorage", () => {
  for (const k of ["AB-1", "AB-2", "AB-3", "AB-4", "AB-5", "AB-6"]) pushRecent("u1", k);
  pushRecent("u1", "ab-3"); // opened again: moves to the front, keys are upper case
  expect(recentKeys("u1")).toEqual(["AB-3", "AB-6", "AB-5", "AB-4", "AB-2"]);
  expect(RECENT_MAX).toBe(5);

  const raw = localStorage.getItem(recentStorageKey("u1"))!;
  expect(JSON.parse(raw)).toEqual(["AB-3", "AB-6", "AB-5", "AB-4", "AB-2"]);
  // Only the keys: nothing else of the task (a private title must not outlive access).
  expect(Object.keys(localStorage)).toEqual(["pm-recent:u1"]);

  // Per user.
  expect(recentKeys("u2")).toEqual([]);
});

test("recentKeys ignores garbage in storage and pushRecent ignores a non-key", () => {
  localStorage.setItem("pm-recent:u1", '["AB-1", 5, "<b>x</b>", "BC-2", "AB-1"]');
  expect(recentKeys("u1")).toEqual(["AB-1", "BC-2"]);
  localStorage.setItem("pm-recent:u1", "{not json");
  expect(recentKeys("u1")).toEqual([]);
  pushRecent("u1", "judul task");
  expect(recentKeys("u1")).toEqual([]);
});

const found = (key: string): LookupResult => ({
  item: { id: `id-${key}`, key, title: `Judul ${key}` } as ItemFull,
  project: { id: "p1", key: key.split("-")[0], name: "Proyek", emoji: "📦" },
});

test("resolveRecent drops keys answering 404", async () => {
  const lookup = vi.fn(async (key: string) => {
    if (key === "PRIV-1") throw new ApiError(404, "item_not_found", "Task tidak ditemukan");
    if (key === "NET-1") throw new ApiError(0, "network", "Tidak dapat terhubung ke server");
    return found(key);
  });
  const out = await resolveRecent(["AB-1", "PRIV-1", "BC-2", "NET-1"], lookup);
  expect(out.map((r) => r.key)).toEqual(["AB-1", "BC-2"]);
  expect(out[0].item.title).toBe("Judul AB-1");
  expect(out[0].project.key).toBe("AB");
  expect(lookup).toHaveBeenCalledTimes(4);
});

test("clearAllRecent forgets every user's keys and nothing else", async () => {
  const { clearAllRecent } = await import("./recentItems");
  pushRecent("u1", "AB-1");
  pushRecent("u2", "BC-2");
  localStorage.setItem("pm-theme", "dark");
  clearAllRecent();
  expect(recentKeys("u1")).toEqual([]);
  expect(recentKeys("u2")).toEqual([]);
  expect(localStorage.getItem("pm-theme")).toBe("dark");
});
