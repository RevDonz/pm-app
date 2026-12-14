"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { ApiError, apiErrorText, newMutationId } from "@/lib/api";
import { pageTitle, pageTrashKey, restorePage } from "@/lib/pages";
import { showSnackbar } from "@/lib/snackbar";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { PageMeta, TrashedPage } from "@/lib/types";

/** "restored"; "gone": it is not in the trash any more (purged); "failed": still there; "busy": this restore is already on its way. */
export type RestoreResult = "restored" | "gone" | "failed" | "busy";

/**
 * Takes a page out of the trash, for Urungkan and Pulihkan: the page shows at
 * once (its sub-pages come with their events), its row leaves the trash, and a
 * snackbar says what is not obvious. `say`: also say that it worked. A page
 * that someone else restored first is a success too (the api answers 200).
 */
export function usePageRestore(sync: ProjectSync, projectId: string) {
  const qc = useQueryClient();
  const busy = useRef(new Set<string>());
  return useCallback(
    async (page: Pick<PageMeta, "id" | "title"> & Partial<Pick<PageMeta, "parent_id">>, { say, focusFallback }: { say: boolean; focusFallback?: string }): Promise<RestoreResult> => {
      if (busy.current.has(page.id)) return "busy";
      busy.current.add(page.id);
      const title = `"${pageTitle(page)}"`;
      const cmid = newMutationId();
      let result: RestoreResult = "restored";
      let text: string | null = null;
      try {
        const answer = await restorePage(page.id, cmid);
        sync.confirm(cmid, { page: answer.page });
        if (answer.moved_to_top) {
          // A parent that is still listed and public is one this person may not put pages under.
          const why = sync.getState().pages.get(page.parent_id ?? "")?.is_public ? "induknya kini publik" : "induknya masih di Sampah";
          text = `${title} dipulihkan ke tingkat atas karena ${why}.`;
        }
        else if (say) text = `${title} dipulihkan.`;
      } catch (err) {
        result = err instanceof ApiError && err.status === 404 ? "gone" : "failed";
        text = result === "gone" ? `${title} sudah tidak ada di Sampah.` : apiErrorText(err, `${title} tidak bisa dipulihkan. Coba lagi.`);
      } finally {
        busy.current.delete(page.id);
      }
      if (result !== "failed") {
        // The events refresh the list too, when they come; pages deleted together leave it together.
        qc.setQueryData<TrashedPage[]>(pageTrashKey(projectId), (rows) => rows?.filter((r) => r.id !== page.id));
        void qc.invalidateQueries({ queryKey: pageTrashKey(projectId) });
      }
      if (text) showSnackbar({ text, focusFallback });
      return result;
    },
    [qc, sync, projectId],
  );
}
