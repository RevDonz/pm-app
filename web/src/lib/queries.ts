import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "./api";
import type { Project, User } from "./types";

export const meKey = ["me"] as const;
export const projectsKey = ["projects"] as const;

export function useMe() {
  return useQuery({
    queryKey: meKey,
    queryFn: async () => (await apiFetch<{ user: User }>("/api/me")).user,
    staleTime: 60_000,
  });
}

export function useProjects(enabled = true) {
  return useQuery({
    queryKey: projectsKey,
    queryFn: () => apiFetch<Project[]>("/api/projects"),
    enabled,
  });
}

export const usersKey = ["users"] as const;

/** Active users (GET /api/users). */
export function useUsers(enabled = true) {
  return useQuery({
    queryKey: usersKey,
    queryFn: () => apiFetch<User[]>("/api/users"),
    enabled,
  });
}

/** Under projectsKey, so a projects_changed frame (which invalidates ["projects"]) refreshes it too. */
export const archivedProjectsKey = ["projects", "archived"] as const;

/** Archived projects the user can see (GET /api/projects?archived=1); a 1.1 api ignores the parameter, so its rows are dropped. */
export function useArchivedProjects(enabled = true) {
  return useQuery({
    queryKey: archivedProjectsKey,
    queryFn: async () => (await apiFetch<Project[]>("/api/projects?archived=1")).filter((p) => !!p.archived_at),
    enabled,
  });
}
