import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { moveProjectInCache } from "./projectArchive";
import { archivedProjectsKey, projectsKey } from "./queries";
import type { Project } from "./types";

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
