"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiErrorText, newMutationId } from "@/lib/api";
import { createPage, setNewPage } from "@/lib/pages";
import { showSnackbar } from "@/lib/snackbar";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { PageMeta } from "@/lib/types";

const CREATE_FAILED = "Halaman tidak bisa dibuat. Coba lagi.";

/** No page is written while the store reloads; says so. */
export function pagesWritable(sync: ProjectSync): boolean {
  if (!sync.getState().resyncing) return true;
  showSnackbar({ text: "Halaman sedang disinkronkan, coba lagi." });
  return false;
}

/**
 * "Halaman baru" of the list, of a page's ⋯ (under `parent`) and of the
 * palette: one page at a time, without a title, opened with the focus in its
 * title. `base`: "/p/KEY/pages" or "/pages". `sync` may be a function, asked
 * for only when a page is made.
 */
export function useCreatePage({ sync, projectId, base }: { sync: ProjectSync | (() => ProjectSync); projectId: string; base: string }) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const busy = useRef(false);
  const latest = useRef({ router, alive: true });
  useEffect(() => {
    latest.current.router = router;
  });
  useEffect(() => {
    const l = latest.current;
    l.alive = true;
    return () => {
      l.alive = false;
    };
  }, []);

  const create = useCallback(
    async (parent: PageMeta | null): Promise<PageMeta | null> => {
      if (busy.current) return null;
      const store = typeof sync === "function" ? sync() : sync;
      if (!pagesWritable(store)) return null;
      busy.current = true;
      setCreating(true);
      const cmid = newMutationId();
      const from = window.location.pathname;
      try {
        const page = await createPage(projectId, parent ? { title: "", parent_id: parent.id } : { title: "" }, cmid);
        store.confirm(cmid, { page });
        // Only when they are still where they asked for it.
        if (latest.current.alive && window.location.pathname === from) {
          setNewPage(page.id);
          latest.current.router.push(`${base}/${page.id}`);
        }
        return page;
      } catch (err) {
        showSnackbar({ text: apiErrorText(err, CREATE_FAILED) });
        return null;
      } finally {
        busy.current = false;
        setCreating(false);
      }
    },
    [base, projectId, sync],
  );
  return { create, creating };
}
