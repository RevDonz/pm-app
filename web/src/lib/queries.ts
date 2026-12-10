import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "./api";
import type { Project, UnreadCount, User } from "./types";

export const meKey = ["me"] as const;
export const projectsKey = ["projects"] as const;
export const unreadKey = ["notifications", "unread-count"] as const;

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

/** Task 17 makes this live through the websocket; until then it is fetched once. */
export function useUnreadCount(enabled = true) {
  return useQuery({
    queryKey: unreadKey,
    queryFn: async () => (await apiFetch<UnreadCount>("/api/notifications/unread-count")).unread_count,
    enabled,
  });
}
