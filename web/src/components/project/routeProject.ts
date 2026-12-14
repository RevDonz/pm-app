"use client";

import { createContext, useContext, useState } from "react";
import { useArchivedProjects, useProjects } from "@/lib/queries";
import type { Project } from "@/lib/types";

export type ProjectLookup =
  | { status: "pending" }
  | { status: "error"; retry: () => void; retrying: boolean }
  | { status: "missing" }
  | { status: "found"; project: Project };

/** The project key in a /p/[key] route param (upper case), or null for a malformed escape such as %E0%A4. */
export function routeKey(param: string): string | null {
  try {
    return decodeURIComponent(param).toUpperCase();
  } catch {
    return null;
  }
}

/**
 * Finds the route's project among the active projects and, failing that, the
 * archived ones (an archived project still opens, spec §5.3). Archiving or
 * restoring refetches both lists and one may answer before the other: while
 * either is fetching, the project found last for this key is kept, so the page
 * does not flash "Proyek tidak ditemukan" and lose its state. `keep`: the same
 * for good, for a screen that may hold text which nobody else has (an open
 * page whose project was taken away): it says itself what happened.
 */
export function useProjectByKey(key: string | null, keep = false): ProjectLookup {
  const active = useProjects();
  const archived = useArchivedProjects();
  const found = key === null ? undefined : (active.data?.find((p) => p.key === key) ?? archived.data?.find((p) => p.key === key));
  const [last, setLast] = useState<Project | null>(null);
  if (found && found !== last) setLast(found);

  if (found) return { status: "found", project: found };
  if (key === null) return { status: "missing" };
  if (last?.key === key && (keep || active.isFetching || archived.isFetching)) return { status: "found", project: last };
  for (const q of [active, archived]) {
    if (q.isPending) return { status: "pending" };
    if (q.isError) return { status: "error", retry: () => void q.refetch(), retrying: q.isFetching };
  }
  return { status: "missing" };
}

/**
 * The project of the current /p/[key] route, resolved once by its layout, and
 * whether it is archived right now (live: the store's project.updated).
 */
export interface RouteProject {
  project: Project;
  archived: boolean;
}

export const RouteProjectContext = createContext<RouteProject | null>(null);

function useRoute(): RouteProject {
  const r = useContext(RouteProjectContext);
  if (!r) throw new Error("useRouteProject: outside the /p/[key] layout");
  return r;
}

export function useRouteProject(): Project {
  return useRoute().project;
}

/** True while the route's project is archived: its pages offer no writes (the api refuses them anyway). */
export function useRouteArchived(): boolean {
  return useRoute().archived;
}
