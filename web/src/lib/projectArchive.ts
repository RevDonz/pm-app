import type { QueryClient } from "@tanstack/react-query";
import { apiFetch, newMutationId } from "./api";
import { archivedProjectsKey, projectsKey } from "./queries";
import type { Project } from "./types";

/** Both lists are ordered like the api's (name, then id). */
function byName(a: Project, b: Project): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Moves a project between the active and the archived list in the cache at
 * once (the sidebar and the route lookup read them), so neither list misses it
 * while the refetch that follows is in flight.
 */
export function moveProjectInCache(qc: QueryClient, out: Project): void {
  const archived = !!out.archived_at;
  const drop = (cur: Project[] | undefined) => cur?.filter((p) => p.id !== out.id);
  const put = (cur: Project[] | undefined) => cur && [...cur.filter((p) => p.id !== out.id), out].sort(byName);
  qc.setQueryData<Project[]>(archived ? projectsKey : archivedProjectsKey, drop);
  qc.setQueryData<Project[]>(archived ? archivedProjectsKey : projectsKey, put);
  void qc.invalidateQueries({ queryKey: projectsKey }); // both lists (archivedProjectsKey sits under it)
}

/** POST /api/projects/{id}/archive or /unarchive (admin, spec §5.3). The api answers the Project DTO. */
export async function setProjectArchived(qc: QueryClient, projectId: string, archived: boolean): Promise<Project> {
  const out = await apiFetch<Project>(`/api/projects/${projectId}/${archived ? "archive" : "unarchive"}`, {
    method: "POST",
    mutationId: newMutationId(),
  });
  moveProjectInCache(qc, out);
  return out;
}
