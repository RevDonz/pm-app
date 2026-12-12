"use client";

import { FileText } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useMemo, useRef } from "react";
import { useRouteProject } from "@/components/project/routeProject";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { changedText, pageTitle, takeNewPage } from "@/lib/pages";
import { setPagePresence } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import { useNow } from "@/lib/useNow";
import { useUser } from "@/lib/user-context";

/**
 * /p/[key]/pages/[id] until the editor lands (3b T22 replaces this file): the
 * page's title and last change, and its presence in the list. A page just made
 * gets the focus in its title; so does one that opened where the list was (on
 * a phone the followed link is gone).
 */
export default function PageScreen() {
  const { id } = useParams<{ id: string }>();
  const project = useRouteProject();
  const state = useProject(project.id);
  const me = useUser();
  const now = useNow();
  const heading = useRef<HTMLHeadingElement>(null);
  const page = state.pages.get(id);
  const known = page !== undefined;
  const members = useMemo(() => new Map(state.members.map((m) => [m.id, m])), [state.members]);

  useEffect(() => {
    if (!known) return;
    setPagePresence(project.id, id);
    return () => setPagePresence(project.id, null);
  }, [project.id, id, known]);
  useEffect(() => {
    // A frame later: after a closing menu or drawer has given its focus back. (takeNewPage inside it: an effect that
    // is run twice, as in development, cancels the first frame.)
    const f = requestAnimationFrame(() => {
      if ((known && takeNewPage(id)) || !document.activeElement || document.activeElement === document.body) heading.current?.focus();
    });
    return () => cancelAnimationFrame(f);
  }, [id, known]);

  if (state.project === null) {
    if (state.status === "error") return null; // PagesShell says so, with Coba lagi
    return (
      <div role="status" aria-busy="true" className="flex flex-col gap-3">
        <span className="sr-only">Memuat halaman…</span>
        <Skeleton className="h-8 w-64 max-w-full rounded-control" />
        <Skeleton className="h-4 w-40 rounded-control" />
      </div>
    );
  }
  return (
    <article className="flex w-full max-w-[760px] flex-col gap-4 xl:mx-auto">
      <header className="flex flex-col gap-1">
        <h2 ref={heading} tabIndex={-1} style={{ outline: "none" }} className="break-words text-2xl font-bold">
          {page ? pageTitle(page) : "Halaman tidak ditemukan."}
        </h2>
        {page && <p className="text-sm text-muted">{changedText(page, members, me.id, now)}</p>}
      </header>
      {page ? (
        <EmptyState icon={FileText} text="Editor halaman belum tersedia." />
      ) : (
        <Link href={`/p/${encodeURIComponent(project.key)}/pages`} className="inline-flex min-h-11 items-center self-start font-semibold text-accent-text underline">
          Kembali ke daftar
        </Link>
      )}
    </article>
  );
}
