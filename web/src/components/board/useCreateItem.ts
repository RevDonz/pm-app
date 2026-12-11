"use client";

import { useCallback, useRef } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { compareItems } from "@/lib/board";
import { parseQuickAdd } from "@/lib/quickadd";
import { between } from "@/lib/rank";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project } from "@/lib/types";
import { useUser } from "@/lib/user-context";

export const TEMP_PREFIX = "tmp-";
export const isTempItem = (it: Pick<Item, "id">) => it.id.startsWith(TEMP_PREFIX);

/**
 * Quick-add: parse the line, show a temporary card at once (applyOptimistic),
 * POST with the same mutation id, then swap in the server's DTO (confirm).
 * Resolves to an error message to show under the input, or null on success;
 * on failure the temporary card is rolled back.
 */
/** Per attempt; a lost response is retried once with the same mutation id (the api replays the item). */
const CREATE_TIMEOUT_MS = 15_000;
const isLost = (err: unknown) => err instanceof ApiError && (err.code === "timeout" || err.code === "network");

export function useCreateItem(project: Project, sync: ProjectSync) {
  const me = useUser();
  // The mutation id of a submission whose outcome is unknown, per column + text: resubmitting the identical text reuses it.
  const unsure = useRef(new Map<string, string>());
  return useCallback(
    async (raw: string, statusId: string | null): Promise<string | null> => {
      const st = sync.getState();
      const parsed = parseQuickAdd(raw, { members: st.members });
      if (parsed.error) return "Format email pemohon tidak valid";
      if (!parsed.title) return "Tulis judul task dulu";

      const status = statusId ? st.statuses.find((s) => s.id === statusId) : undefined;
      let last: string | undefined;
      if (statusId) {
        const col = [...st.items.values()].filter((i) => i.status_id === statusId).sort(compareItems);
        last = col.at(-1)?.sort_key;
      }
      let sortKey: string | undefined;
      if (statusId) {
        try {
          sortKey = between(last);
        } catch {
          sortKey = undefined; // malformed neighbour key: let the server append
        }
      }

      const retryKey = `${statusId ?? ""}\n${raw.trim()}`;
      const cmid = unsure.current.get(retryKey) ?? newMutationId();
      const now = new Date().toISOString();
      const temp: Item = {
        id: TEMP_PREFIX + cmid,
        project_id: project.id,
        number: 0,
        key: `${project.key}-…`,
        type: parsed.type ?? "task",
        title: parsed.title,
        has_description: false,
        description_rev: 0,
        status_id: status?.id ?? statusId ?? "",
        priority: parsed.priority ?? "none",
        sort_key: sortKey ?? "",
        due_date: null,
        assignee_ids: parsed.assigneeIds,
        label_ids: [],
        created_by: me.id,
        requester: parsed.requesterEmail
          ? { name: parsed.requesterEmail.split("@")[0], email: parsed.requesterEmail, confirmation: null, last_email: null }
          : null,
        bug: null,
        version: 0,
        created_at: now,
        updated_at: now,
      };
      sync.applyOptimistic(cmid, (s) => ({ ...s, items: new Map(s.items).set(temp.id, temp) }));
      const post = () =>
        apiFetch<Item>(`/api/projects/${encodeURIComponent(project.id)}/items`, {
          method: "POST",
          mutationId: cmid,
          timeoutMs: CREATE_TIMEOUT_MS,
          json: {
            type: parsed.type,
            title: parsed.title,
            status_id: statusId ?? undefined,
            priority: parsed.priority,
            assignee_ids: parsed.assigneeIds.length ? parsed.assigneeIds : undefined,
            requester_email: parsed.requesterEmail,
            sort_key: sortKey,
          },
        });
      try {
        let dto: Item;
        try {
          dto = await post();
        } catch (err) {
          if (!isLost(err)) throw err;
          dto = await post(); // same mutation id: the api answers with the item if the first one got through
        }
        unsure.current.delete(retryKey);
        sync.confirm(cmid, { item: dto });
        return null;
      } catch (err) {
        if (isLost(err)) unsure.current.set(retryKey, cmid);
        else unsure.current.delete(retryKey);
        sync.rollback(cmid);
        return err instanceof ApiError ? err.message : "Gagal menambah task";
      }
    },
    [me.id, project.id, project.key, sync],
  );
}
