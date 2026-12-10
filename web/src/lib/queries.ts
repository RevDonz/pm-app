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
