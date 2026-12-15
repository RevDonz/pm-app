"use client";

import { ChevronDown } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { useAppName } from "@/components/brand/AppNameProvider";
import { BrandLogo } from "@/components/brand/Logo";
import { PageTextSkeleton } from "@/components/pages/PageTextSkeleton";
import { cn } from "@/components/ui/cn";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { ApiError } from "@/lib/api";
import { fetchSharedRoot, fetchSharedSub, type SharedPage, type SharedRoot } from "@/lib/pageShare";
import { pageTitle } from "@/lib/pages";
import type { SharedTask } from "@/lib/taskShare";
import type { Member } from "@/lib/types";
import { SharedTaskView } from "./SharedTaskView";

// The page schema (TipTap) draws on the client only.
const PageContent = dynamic(() => import("@/components/pages/PageContent").then((m) => m.PageContent), { ssr: false, loading: () => <PageTextSkeleton /> });

/** Nobody: the server has already replaced every mention with a neutral word. */
const NO_MEMBERS = new Map<string, Member>();

type Load =
  | { kind: "loading" }
  | { kind: "gone" }
  | { kind: "failed" }
  /** Too many are opening documents right now (503); the link is fine. */
  | { kind: "busy" }
  /** `page` null: this sub-page is not there (any more). */
  | { kind: "ready"; root: SharedRoot; page: SharedPage | null }
  | { kind: "task"; task: SharedTask };

const isGone = (err: unknown) => err instanceof ApiError && err.status === 404;

/**
 * A public link (/s/{token}): a shared page (`sub` = one of its sub-pages) with title, text and the way between
 * them, or a shared task (SharedTaskView), for someone without an account. Every view reads the link again, so one that was switched off shows nothing more.
 */
export function SharedPageView({ token, sub }: { token: string; sub: string | null }) {
  const [attempt, setAttempt] = useState(0);
  const appName = useAppName();
  // Phones: whether the list of sub-pages is unfolded. Wider screens always show it.
  const [listOpen, setListOpen] = useState(false);
  const listId = useId();
  const key = `${token} ${sub ?? ""} ${attempt}`;
  const [loaded, setLoaded] = useState<{ key: string; load: Load } | null>(null);
  const load: Load = loaded?.key === key ? loaded.load : { kind: "loading" };

  useEffect(() => {
    const ctl = new AbortController();
    void (async () => {
      let next: Load;
      try {
        const root = await fetchSharedRoot(token, ctl.signal);
        if ("kind" in root) next = { kind: "task", task: root };
        else {
          const page = sub === null ? root : await fetchSharedSub(token, sub, ctl.signal).catch((err) => (isGone(err) ? null : Promise.reject(err)));
          next = { kind: "ready", root, page };
        }
      } catch (err) {
        const busy = err instanceof ApiError && err.status === 503;
        next = { kind: isGone(err) ? "gone" : busy ? "busy" : "failed" };
      }
      if (!ctl.signal.aborted) setLoaded({ key, load: next });
    })();
    return () => ctl.abort();
  }, [token, sub, key]);

  const title = load.kind === "task" ? load.task.title : load.kind === "ready" && load.page ? pageTitle(load.page) : null;
  useEffect(() => {
    if (title) document.title = `${title} · ${appName}`;
  }, [title, appName]);

  if (load.kind === "loading") {
    return (
      <Frame>
        <PageTextSkeleton />
      </Frame>
    );
  }
  if (load.kind === "failed" || load.kind === "busy") {
    const busy = load.kind === "busy";
    return (
      <Frame>
        <LoadFailed
          title={busy ? "Halaman sedang ramai dibuka." : "Halaman tidak bisa dimuat."}
          hint={busy ? "Tautannya masih berlaku. Coba lagi sebentar lagi." : "Periksa sambungan, atau tunggu sebentar."}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      </Frame>
    );
  }
  if (load.kind === "gone") {
    return (
      <Frame>
        <Unavailable />
      </Frame>
    );
  }

  if (load.kind === "task") {
    return (
      <Frame>
        <SharedTaskView token={token} task={load.task} />
      </Frame>
    );
  }

  const base = `/s/${encodeURIComponent(token)}`;
  const { root, page } = load;
  const entries = [{ id: null as string | null, title: root.title }, ...root.subpages];
  return (
    <Frame>
      {root.subpages.length > 0 && (
        <nav aria-label="Halaman yang dibagikan" className="mb-6 rounded-card border border-border bg-surface p-1">
          <button
            type="button"
            aria-expanded={listOpen}
            aria-controls={listId}
            onClick={() => setListOpen((o) => !o)}
            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-control px-3 text-sm font-semibold hover:bg-bg md:hidden"
          >
            Daftar halaman ({entries.length})
            <ChevronDown aria-hidden className={cn("size-4 shrink-0", listOpen && "rotate-180")} />
          </button>
          <ul id={listId} className={cn(!listOpen && "max-md:hidden")}>
            {entries.map((e) => (
              <li key={e.id ?? ""} className={cn(e.id !== null && "pl-4")}>
                <Link
                  href={e.id === null ? base : `${base}?p=${encodeURIComponent(e.id)}`}
                  prefetch={false}
                  onClick={() => setListOpen(false)}
                  aria-current={e.id === sub ? "page" : undefined}
                  className="flex min-h-11 items-center rounded-control px-3 text-sm font-semibold break-words text-text [overflow-wrap:anywhere] hover:bg-bg aria-[current=page]:bg-accent/10 aria-[current=page]:text-accent-text md:min-h-9"
                >
                  {pageTitle(e)}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
      {page === null ? (
        <>
          <Unavailable title="Sub-halaman tidak tersedia." hint="Sub-halaman ini sudah dihapus atau dipindahkan." />
          <Link href={base} className="mt-3 inline-flex min-h-11 items-center font-semibold text-accent-text underline">
            Kembali ke halaman utama
          </Link>
        </>
      ) : (
        <article className="min-w-0 [overflow-wrap:anywhere]">
          <h1 className="mb-3 text-2xl font-bold">{pageTitle(page)}</h1>
          <PageContent content={page.content} members={NO_MEMBERS} />
        </article>
      )}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  const appName = useAppName();
  return (
    <main className="mx-auto w-full max-w-[760px] px-4 py-8">
      <header className="mb-6 flex text-lg font-bold">
        <BrandLogo name={appName} className="h-8" />
      </header>
      {children}
      <p className="mt-10 border-t border-border pt-3 text-xs text-muted">Halaman ini dibagikan untuk dibaca saja.</p>
    </main>
  );
}

function Unavailable({ title = "Halaman tidak tersedia.", hint = "Tautan ini sudah dimatikan." }: { title?: string; hint?: string }) {
  return (
    <div>
      <h1 className="text-2xl font-bold">{title}</h1>
      <p className="mt-2 text-muted">{hint}</p>
    </div>
  );
}
