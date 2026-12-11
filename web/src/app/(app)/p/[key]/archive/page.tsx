"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useCallback } from "react";
import { ArchiveScreen } from "@/components/archive/ArchiveScreen";
import { ItemPanel } from "@/components/item/ItemPanel";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { searchString } from "@/lib/filter";
import { useLookupInvalidation } from "@/lib/lookup";
import { useProject } from "@/lib/sync/useProject";
import type { Item } from "@/lib/types";

/** /p/[key]/archive: the project's archived tasks (spec §5.3); a row opens its read-only panel (?item=KEY). */
export default function ArchivePage() {
  return (
    <Suspense fallback={null}>
      <ArchiveRoute />
    </Suspense>
  );
}

function ArchiveRoute() {
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  // The panel's copy of an archived task comes from the lookup cache: keep it in step with this project's events.
  useLookupInvalidation(state.sync);
  const search = useSearchParams();
  const pathname = usePathname();
  const itemKey = search.get("item");

  // Like the task page: the panel lives in the URL, written with the history API (no server round trip).
  const closePanel = useCallback(() => {
    const q = new URLSearchParams(window.location.search);
    q.delete("item");
    const qs = searchString(q);
    window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
  }, [pathname]);
  const openKey = useCallback(
    (key: string) => {
      const q = new URLSearchParams(window.location.search);
      q.set("item", key);
      window.history.replaceState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
  );
  const itemHref = useCallback((it: Item) => `?item=${encodeURIComponent(it.key)}`, []);
  const openItem = useCallback(
    (it: Item) => {
      const q = new URLSearchParams(window.location.search);
      q.set("item", it.key);
      window.history.pushState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
  );

  const loaded = state.project !== null;
  // Against an api older than protocol 3 there is no archive (the tab is hidden too).
  if (loaded && !state.fase2) {
    return (
      <p role="status" className="mx-auto mt-16 max-w-md text-center text-base text-muted">
        Arsip belum tersedia di server ini.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <ArchiveScreen
        projectId={project.id}
        sync={state.sync}
        statuses={state.statuses}
        projectArchived={archived}
        hrefFor={itemHref}
        onOpen={openItem}
      />
      {loaded && itemKey && <ItemPanel itemKey={itemKey} project={state} onClose={closePanel} onOpenKey={openKey} />}
    </div>
  );
}
