"use client";

import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useRef } from "react";
import { ApiError, apiFetch, newMutationId, WRITE_TIMEOUT_MS } from "@/lib/api";
import { compareItems } from "@/lib/board";
import { parseQuickAdd } from "@/lib/quickadd";
import { between } from "@/lib/rank";
import { stakeholdersKey, type Stakeholder } from "@/lib/stakeholders";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { todayWIB } from "@/lib/wib";

export const TEMP_PREFIX = "tmp-";
export const isTempItem = (it: Pick<Item, "id">) => it.id.startsWith(TEMP_PREFIX);

/** Per attempt. */
const CREATE_TIMEOUT_MS = WRITE_TIMEOUT_MS;
/** An unanswered submission is only "the same one" for this long; later, identical text is a new task. */
const REUSE_WINDOW_MS = 2 * 60_000;
const isLost = (err: unknown) => err instanceof ApiError && (err.code === "timeout" || err.code === "network");

/** What a quick add knows about its place besides the status: sent with the text, never typed. */
export interface CreateExtra {
  /** The panel's sub-task quick add. */
  parent_id?: string;
  /** The quick add on a cycle's page. */
  cycle_id?: string;
  /** The quick add on a module's page. */
  module_id?: string;
  /** Kalender's "+" on a day, YYYY-MM-DD. */
  due_date?: string;
}

/**
 * Quick-add: parse the line, show a temporary card at once (applyOptimistic),
 * POST with a mutation id, then swap in the server's DTO (confirm; a 200 replay
 * counts like a 201). A lost response (timeout or network error) is retried once
 * with the same id, and if that fails too the identical text in the same column
 * reuses the id for 2 minutes, so the api never creates the task twice.
 * Resolves to an error message to show under the input, or null on success;
 * on failure the temporary card is rolled back. `onCreated` gets the confirmed
 * DTO once per created task (the page uses it to say when a filter hides it).
 *
 * `extra.parent_id` (the panel's sub-task quick add) creates a sub-task: the request
 * sends parent_id and no cycle_id, so the server copies the parent's cycle
 * unless it has ended (ruling B3, F31); the temporary card guesses the same.
 * `extra.cycle_id` (the quick add on a cycle's page, spec §5.2 ruling "token input cepat") sends cycle_id;
 * `extra.module_id` (the quick add on a module's page, spec §5.8) sends module_ids [module_id];
 * `extra.due_date` (the "+" on a Kalender day, spec §5.3) sends due_date.
 *
 * `opts.intake` (the Intake page's "Catat permintaan…", spec §5.5) records a
 * request instead: `intake: true`, no status or sort key (the api puts it in
 * the first backlog status), and the temporary row waits in the intake list.
 */
export function useCreateItem(
  project: Pick<Project, "id" | "key">,
  sync: ProjectSync,
  onCreated?: (item: Item) => void,
  opts?: { intake?: boolean }, // --- T31
) {
  const intake = !!opts?.intake; // --- T31
  const me = useUser();
  // Read only: the list is cached once quick add has offered it for a "req:".
  const queries = useContext(QueryClientContext);
  const created = useRef(onCreated);
  useEffect(() => {
    created.current = onCreated;
  });
  // The mutation id of a submission whose outcome is unknown, per column + text: resubmitting the identical text reuses it.
  const unsure = useRef(new Map<string, { cmid: string; at: number }>());
  return useCallback(
    async (raw: string, statusId: string | null, extra: CreateExtra = {}): Promise<string | null> => {
      const { parent_id: parentId, cycle_id: cycleId, module_id: moduleId, due_date: dueDate } = extra;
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
      if (statusId && !intake) {
        try {
          sortKey = between(last);
        } catch {
          sortKey = undefined; // malformed neighbour key: let the server append
        }
      }

      const retryKey = `${statusId ?? ""}\n${parentId ?? ""}\n${cycleId ?? ""}\n${moduleId ?? ""}\n${dueDate ?? ""}\n${raw.trim()}`;
      const parentCycle = parentId ? st.items.get(parentId)?.cycle_id : null;
      const cycle = parentCycle ? st.cycles.get(parentCycle) : undefined;
      const inherited = cycleId ?? (cycle && cycle.end_date >= todayWIB() ? cycle.id : null);
      const prev = unsure.current.get(retryKey);
      const cmid = prev && Date.now() - prev.at < REUSE_WINDOW_MS ? prev.cmid : newMutationId();
      const now = new Date().toISOString();
      const requesterName = queries?.getQueryData<Stakeholder[]>(stakeholdersKey)?.find((s) => s.email === parsed.requesterEmail)?.name;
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
        due_date: dueDate ?? null,
        assignee_ids: parsed.assigneeIds,
        label_ids: [],
        created_by: me.id,
        requester: parsed.requesterEmail
          ? { name: requesterName ?? parsed.requesterEmail.split("@")[0], email: parsed.requesterEmail, confirmation: null, last_email: null }
          : null,
        requesters: parsed.requesterEmail ? [{ name: requesterName ?? parsed.requesterEmail.split("@")[0], email: parsed.requesterEmail, confirmed: false, last_email: null }] : [],
        bug: null,
        version: 0,
        created_at: now,
        updated_at: now,
        ...(parentId ? { parent_id: parentId } : {}),
        ...(inherited ? { cycle_id: inherited } : {}),
        ...(moduleId ? { module_ids: [moduleId] } : {}),
        ...(intake ? { intake_state: "pending" as const } : {}), // --- T31
      };
      sync.applyOptimistic(cmid, (s) =>
        // --- T31: a request waits in the intake list, never on the board.
        intake ? { ...s, intake: new Map(s.intake).set(temp.id, temp) } : { ...s, items: new Map(s.items).set(temp.id, temp) },
      );
      const post = () =>
        apiFetch<Item>(`/api/projects/${encodeURIComponent(project.id)}/items`, {
          method: "POST",
          mutationId: cmid,
          timeoutMs: CREATE_TIMEOUT_MS,
          json: {
            type: parsed.type,
            title: parsed.title,
            status_id: intake ? undefined : (statusId ?? undefined),
            priority: parsed.priority,
            assignee_ids: parsed.assigneeIds.length ? parsed.assigneeIds : undefined,
            requesters: parsed.requesterEmail ? [{ name: requesterName ?? "", email: parsed.requesterEmail }] : undefined,
            sort_key: sortKey,
            parent_id: parentId,
            ...(cycleId ? { cycle_id: cycleId } : {}),
            ...(moduleId ? { module_ids: [moduleId] } : {}),
            ...(dueDate ? { due_date: dueDate } : {}),
            ...(intake ? { intake: true } : {}), // --- T31
          },
        });
      let dto: Item;
      try {
        try {
          dto = await post();
        } catch (err) {
          if (!isLost(err)) throw err;
          dto = await post(); // same mutation id: the api answers with the item if the first one got through
        }
        unsure.current.delete(retryKey);
        sync.confirm(cmid, { item: dto });
      } catch (err) {
        if (isLost(err)) unsure.current.set(retryKey, { cmid, at: Date.now() });
        else unsure.current.delete(retryKey);
        sync.rollback(cmid);
        return err instanceof ApiError ? err.message : "Gagal menambah task";
      }
      try {
        created.current?.(dto);
      } catch (err) {
        console.error(err); // the task exists: a failing listener must not turn it into an error under the input
      }
      return null;
    },
    [me.id, project.id, project.key, sync, intake, queries],
  );
}
