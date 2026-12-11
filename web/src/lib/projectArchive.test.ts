import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "./api";
import { moveProjectInCache, setProjectArchived } from "./projectArchive";
import { archivedProjectsKey, projectsKey } from "./queries";
import type { Project } from "./types";

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("./api", async (orig) => ({ ...(await orig<typeof import("./api")>()), apiFetch: mocks.apiFetch }));
beforeEach(() => mocks.apiFetch.mockReset());

const p = (id: string, name: string, archived_at: string | null = null): Project => ({
  id,
  key: id.toUpperCase(),
  name,
  emoji: "",
  is_private: false,
  created_at: "2026-12-01T00:00:00Z",
  archived_at,
  auto_archive_days: null,
});

test("moveProjectInCache: archiving moves the project from the active list to the archived one, and back on restore", () => {
  const qc = new QueryClient();
  qc.setQueryData(projectsKey, [p("a", "Alfa"), p("b", "Beta")]);
  qc.setQueryData(archivedProjectsKey, [p("c", "Citra", "2026-12-02T00:00:00Z")]);

  moveProjectInCache(qc, p("a", "Alfa", "2026-12-10T00:00:00Z"));
  expect(qc.getQueryData<Project[]>(projectsKey)!.map((x) => x.id)).toEqual(["b"]);
  expect(qc.getQueryData<Project[]>(archivedProjectsKey)!.map((x) => x.id)).toEqual(["a", "c"]);

  moveProjectInCache(qc, p("a", "Alfa"));
  expect(qc.getQueryData<Project[]>(projectsKey)!.map((x) => x.id)).toEqual(["a", "b"]);
  expect(qc.getQueryData<Project[]>(archivedProjectsKey)!.map((x) => x.id)).toEqual(["c"]);
});

test("moveProjectInCache: a list not loaded yet stays unloaded", () => {
  const qc = new QueryClient();
  qc.setQueryData(projectsKey, [p("a", "Alfa")]);
  moveProjectInCache(qc, p("a", "Alfa", "2026-12-10T00:00:00Z"));
  expect(qc.getQueryData(archivedProjectsKey)).toBeUndefined();
  expect(qc.getQueryData<Project[]>(projectsKey)).toEqual([]);
});

test("setProjectArchived: POSTs /archive (or /unarchive) with a mutation id and moves the answered project between the lists", async () => {
  const qc = new QueryClient();
  qc.setQueryData(projectsKey, [p("a", "Alfa"), p("b", "Beta")]);
  qc.setQueryData(archivedProjectsKey, []);
  mocks.apiFetch.mockResolvedValueOnce(p("a", "Alfa", "2026-12-11T00:00:00Z"));
  const out = await setProjectArchived(qc, "a", true);
  expect(out.archived_at).toBe("2026-12-11T00:00:00Z");
  const [path, init] = mocks.apiFetch.mock.calls[0];
  expect(path).toBe("/api/projects/a/archive");
  expect(init.method).toBe("POST");
  expect(init.mutationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(qc.getQueryData<Project[]>(projectsKey)!.map((x) => x.id)).toEqual(["b"]);
  expect(qc.getQueryData<Project[]>(archivedProjectsKey)!.map((x) => x.id)).toEqual(["a"]);

  mocks.apiFetch.mockResolvedValueOnce(p("a", "Alfa"));
  await setProjectArchived(qc, "a", false);
  expect(mocks.apiFetch.mock.calls[1][0]).toBe("/api/projects/a/unarchive");
  expect(qc.getQueryData<Project[]>(projectsKey)!.map((x) => x.id)).toEqual(["a", "b"]);
  expect(qc.getQueryData<Project[]>(archivedProjectsKey)).toEqual([]);
});

test("setProjectArchived: a refusal (409) rejects and leaves both lists as they were", async () => {
  const qc = new QueryClient();
  const active = [p("a", "Alfa")];
  qc.setQueryData(projectsKey, active);
  qc.setQueryData(archivedProjectsKey, []);
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "conflict", "Tidak bisa."));
  await expect(setProjectArchived(qc, "a", true)).rejects.toBeInstanceOf(ApiError);
  expect(qc.getQueryData(projectsKey)).toBe(active);
  expect(qc.getQueryData(archivedProjectsKey)).toEqual([]);
});
