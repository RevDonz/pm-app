"use client";

import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { deletedText, fetchTrash, pageTitle, pageTrashKey } from "@/lib/pages";
import { useProject } from "@/lib/sync/useProject";
import type { TrashedPage } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { usePageRestore } from "./usePageRestore";

const rowSelector = (id: string) => `[data-trash-row="${id}"]`;
const focusIsNowhere = () => !document.activeElement || document.activeElement === document.body;

function TrashSkeleton() {
  return (
    <div role="status" aria-busy="true" className="overflow-hidden rounded-card border border-border bg-surface">
      <span className="sr-only">Memuat sampah…</span>
      {[52, 64, 44].map((w, i) => (
        <div key={i} aria-hidden data-skeleton-row="" className="flex items-center gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
          <div className="flex min-w-0 flex-1 flex-col gap-2 py-1">
            <div style={{ width: `${w}%` }}>
              <Skeleton className="h-4 rounded-control" />
            </div>
            <Skeleton className="h-3 w-36 rounded-control" />
          </div>
          <Skeleton className="h-11 w-24 rounded-control md:h-9" />
        </div>
      ))}
    </div>
  );
}

/** The trash of a project's pages (spec §5.6.9): the last 30 days, newest first. PagesShell keeps it fresh from the events. */
export function TrashList() {
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const me = useUser();
  const trash = useQuery({ queryKey: pageTrashKey(project.id), queryFn: () => fetchTrash(project.id), refetchOnMount: "always" });
  const members = useMemo(() => new Map(state.members.map((m) => [m.id, m])), [state.members]);
  const restore = usePageRestore(state.sync, project.id);
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusIsNowhere()) heading.current?.focus();
  }, []);
  // The button is off during the request, and its row may be gone after it: then the focus goes to the first of
  // these rows that is there, else to the heading. Not when the user has moved on.
  const settled = useRef<{ id: string; places: string[] } | null>(null);
  useEffect(() => {
    const s = settled.current;
    settled.current = null;
    const el = document.activeElement;
    if (!s || !(focusIsNowhere() || el === heading.current || el?.closest(rowSelector(s.id)))) return;
    for (const id of s.places) {
      const next = document.querySelector<HTMLButtonElement>(`${rowSelector(id)} button`);
      if (next && !next.disabled) return next.focus();
    }
    heading.current?.focus();
  }, [restoring]);

  const onRestore = async (page: TrashedPage) => {
    const rows = [...document.querySelectorAll<HTMLElement>("[data-trash-row]")].map((r) => r.dataset.trashRow!);
    const at = rows.indexOf(page.id);
    setRestoring((s) => new Set(s).add(page.id));
    const result = await restore(page, { say: true, focusFallback: "[data-trash-heading]" });
    if (result === "busy") return;
    // The same button when the row is still there, else the row after it, else the one before.
    settled.current = { id: page.id, places: result === "failed" ? [page.id] : [...rows.slice(at + 1), ...rows.slice(0, at).reverse()] };
    setRestoring((s) => {
      const next = new Set(s);
      next.delete(page.id);
      return next;
    });
  };

  // PagesShell says that the project could not be loaded, with Coba lagi.
  if (state.project === null && state.status === "error") return null;
  return (
    <section className="flex w-full max-w-[760px] flex-col gap-3 xl:mx-auto">
      <h2 ref={heading} tabIndex={-1} data-trash-heading="" style={{ outline: "none" }} className="flex min-h-11 items-center gap-2 text-lg font-bold md:min-h-9">
        <Trash2 aria-hidden className="size-5 text-muted" />
        Sampah
      </h2>
      {trash.isError && !trash.data ? (
        <LoadFailed title="Sampah tidak bisa dimuat." onRetry={() => void trash.refetch()} busy={trash.isFetching} level={3} />
      ) : !trash.data || state.project === null ? (
        <TrashSkeleton />
      ) : trash.data.length === 0 ? (
        <EmptyState icon={Trash2} text="Sampah kosong." role="status" />
      ) : (
        <ul aria-label="Sampah" className="overflow-hidden rounded-card border border-border bg-surface">
          {trash.data.map((p) => (
            <li key={p.id} data-trash-row={p.id} className="flex items-center gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <p data-trash-title="" className="break-words text-base font-semibold text-text">
                  {pageTitle(p)}
                </p>
                <p data-trash-note="" className="text-xs text-muted">
                  {deletedText(p, members, me.id)}
                </p>
              </div>
              {!archived && (
                <Button variant="secondary" loading={restoring.has(p.id)} onClick={() => void onRestore(p)} aria-label={`Pulihkan ${pageTitle(p)}`} className="shrink-0">
                  Pulihkan
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
