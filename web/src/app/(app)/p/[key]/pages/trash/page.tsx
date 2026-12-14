"use client";

import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { useRouteProject } from "@/components/project/routeProject";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { fetchTrash, pageTitle, pageTrashKey } from "@/lib/pages";

/** /p/[key]/pages/trash until 3b T23 replaces it with Pulihkan and who deleted what: the titles, so "Sampah (3)" leads somewhere. */
export default function PagesTrash() {
  const project = useRouteProject();
  const trash = useQuery({ queryKey: pageTrashKey(project.id), queryFn: () => fetchTrash(project.id) });
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) heading.current?.focus();
  }, []);
  return (
    <section className="flex w-full max-w-[760px] flex-col gap-3 xl:mx-auto">
      <h2 ref={heading} tabIndex={-1} style={{ outline: "none" }} className="flex items-center gap-2 text-lg font-bold">
        <Trash2 aria-hidden className="size-5 text-muted" />
        Sampah
      </h2>
      {trash.data ? (
        trash.data.length === 0 ? (
          <EmptyState icon={Trash2} text="Sampah kosong." role="status" />
        ) : (
          <ul aria-label="Sampah" className="divide-y divide-border rounded-card border border-border bg-surface">
            {trash.data.map((p) => (
              <li key={p.id} className="break-words px-4 py-3 text-base font-semibold">
                {pageTitle(p)}
              </li>
            ))}
          </ul>
        )
      ) : trash.isError ? (
        <LoadFailed title="Sampah tidak bisa dimuat." onRetry={() => void trash.refetch()} busy={trash.isFetching} />
      ) : (
        <div role="status" aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only">Memuat sampah…</span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-11 rounded-card" />
          ))}
        </div>
      )}
    </section>
  );
}
