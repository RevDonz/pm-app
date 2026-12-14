"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, FileText, PanelLeftOpen, Search, SearchX, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useSelectedLayoutSegment } from "next/navigation";
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { cn } from "@/components/ui/cn";
import { buildPageTree, fetchTrash, filterPageTree, GENERAL_PROJECT, keepOpenBy, pagesBase, pagesOpenBy, pageTrashKey, siblingsOf } from "@/lib/pages";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow } from "@/lib/useNow";
import { useUser } from "@/lib/user-context";
import type { PageMeta } from "@/lib/types";
import { DeletePageDialog } from "./DeletePageDialog";
import { MovePageDialog } from "./MovePageDialog";
import { NewPageButton } from "./NewPageButton";
import { PageTree, type PageTreeActions } from "./PageTree";
import { PagesShellContext, type PagesShellValue } from "./pagesShellContext";
import { ANY_NEW_BUTTON, focusPageSoon, menuSelector, usePageActions } from "./usePageActions";

/** Deletes come one event per page: ask for the trash once they have settled. */
const TRASH_REFRESH_MS = 300;

/** How many pages are in the trash (0 while unknown: the link only shows when there is something behind it). */
function useTrashCount(projectId: string, sync: ProjectSync, enabled: boolean): number {
  const qc = useQueryClient();
  const trash = useQuery({ queryKey: pageTrashKey(projectId), queryFn: () => fetchTrash(projectId), enabled });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = sync.onApplied((e) => {
      if (e !== null && e.type !== "page.deleted" && e.type !== "page.restored") return;
      clearTimeout(timer);
      timer = setTimeout(() => void qc.invalidateQueries({ queryKey: pageTrashKey(projectId) }), TRASH_REFRESH_MS);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [sync, qc, projectId]);
  return trash.data?.length ?? 0;
}

function ListSkeleton() {
  return (
    <div role="status" aria-busy="true" className="overflow-hidden rounded-card border border-border bg-surface">
      <span className="sr-only">Memuat halaman…</span>
      {[62, 48, 70, 40, 56, 66].map((w, i) => (
        <div key={i} aria-hidden data-skeleton-row="" className="flex items-center gap-3 border-b border-border px-3 py-3 last:border-b-0">
          <Skeleton className="size-4 shrink-0 rounded-control" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div style={{ width: `${w}%` }}>
              <Skeleton className="h-4 rounded-control" />
            </div>
            <Skeleton className="h-3 w-32 rounded-control" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The Halaman tab (spec §5.6.9, P24), around every /p/[key]/pages and /pages route:
 * - from 1280 px the list is a 280 px sidebar, the open page beside it (nothing open: a hint);
 * - at 768–1279 px an open page has the full width and the list is a drawer ("Daftar halaman");
 * - below 768 px the list and an open page are two screens.
 * An empty, loading or failed list takes the full width. `children` (the open
 * page, the trash) keeps its place in the tree in all of them, so an editor
 * survives a resize or a reload of the store.
 */
export function PagesShell({ children }: { children: ReactNode }) {
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const { sync } = state;
  const user = useUser();
  const openId = useSelectedLayoutSegment();
  const wide = useMediaQuery("(min-width: 1280px)");
  const phone = useMediaQuery("(max-width: 767px)");
  const now = useNow();
  const searchId = useId();
  const base = pagesBase(project.key);
  const general = project.id === GENERAL_PROJECT.id;
  const loaded = state.project !== null;

  const [query, setQuery] = useState("");
  // Typing stays ahead of the list when there are many pages.
  const q = useDeferredValue(query).trim();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [moving, setMoving] = useState<string | null>(null);
  // Open for the page it was opened on: going to another one closes it.
  const [drawerOn, setDrawerOn] = useState<string | null>(null);
  // Forgotten for good (adjusted while rendering): neither may come back by itself when its page does.
  if (drawerOn !== null && drawerOn !== openId) setDrawerOn(null);
  if (moving !== null && loaded && !state.pages.has(moving)) setMoving(null);
  const [deleting, setDeleting] = useState<{ id: string; focusBack: string } | null>(null);
  if (deleting !== null && loaded && (archived || !state.pages.has(deleting.id))) setDeleting(null);

  const show = useCallback((parentId: string) => {
    setCollapsed((cur) => {
      if (!cur.has(parentId)) return cur;
      const next = new Set(cur);
      next.delete(parentId);
      return next;
    });
  }, []);
  const { create, creating, announcement, shift, reorder, changeParent, remove } = usePageActions({ sync, projectId: project.id, base, openId, onShow: show });
  // Back on the list where the page was (a phone's two screens): its row gets the focus, not nothing.
  const lastOpen = useRef(openId);
  useEffect(() => {
    const was = lastOpen.current;
    lastOpen.current = openId;
    if (openId === null && was !== null && (!document.activeElement || document.activeElement === document.body)) focusPageSoon(`[data-page-row="${was}"] a`);
  }, [openId]);
  const trashed = useTrashCount(project.id, sync, loaded && state.fase3);

  const tree = useMemo(() => buildPageTree(state.pages.values()), [state.pages]);
  const shown = useMemo(() => filterPageTree(tree, q), [tree, q]);
  const members = useMemo(() => new Map(state.members.map((m) => [m.id, m])), [state.members]);
  // Presence frames come for every task someone opens: the rows hear only of a change in who has a page open.
  const openNow = useMemo(() => pagesOpenBy(state.presence, members, user.id), [state.presence, members, user.id]);
  const [openBy, setOpenBy] = useState(openNow);
  const kept = keepOpenBy(openBy, openNow);
  if (kept !== openBy) setOpenBy(kept);
  const me = useMemo(() => ({ id: user.id, admin: user.role === "admin" }), [user.id, user.role]);
  const askDelete = useCallback((p: PageMeta, focusBack = menuSelector(p.id)) => setDeleting({ id: p.id, focusBack }), []);
  const shell = useMemo<PagesShellValue>(() => ({ askDelete }), [askDelete]);
  const actions = useMemo<PageTreeActions>(
    () => ({
      addSub: (p) => void create(p),
      openMove: (p) => setMoving(p.id),
      shift,
      reorder,
      remove: (p) => askDelete(p),
      toggle: (id) =>
        setCollapsed((cur) => {
          const next = new Set(cur);
          if (!next.delete(id)) next.add(id);
          return next;
        }),
      navigated: () => setDrawerOn(null),
    }),
    [create, shift, reorder, askDelete],
  );

  const forbidden = state.status === "forbidden" && (
    <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
      Anda tidak lagi punya akses ke {general ? "halaman ini" : "proyek ini"}
    </p>
  );
  // An open page stays: what was typed in it exists only there (its AccessRevokedDialog leads out).
  if (forbidden && !(loaded && openId !== null && openId !== "trash")) return forbidden;
  // An api older than protocol 4 has no pages (the tab is hidden too).
  if (loaded && !state.fase3) {
    return (
      <p role="status" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold">
        Halaman belum tersedia.
      </p>
    );
  }

  const filled = loaded && tree.length > 0;
  const split = wide && (openId !== null || filled);
  const inDrawer = !wide && !phone && openId !== null;
  const drawerOpen = inDrawer && drawerOn === openId;
  const movingPage = moving ? state.pages.get(moving) : undefined;
  const deletingPage = deleting ? state.pages.get(deleting.id) : undefined;
  const deletingSubs = deletingPage ? siblingsOf(state.pages.values(), deletingPage.id) : [];
  const failed = !loaded && state.status === "error";
  const loadFailed = <LoadFailed title="Halaman tidak bisa dimuat." onRetry={() => retryProject(project.id)} />;
  const newButton = archived ? undefined : <NewPageButton onCreate={() => void create(null)} busy={creating} />;

  const list = forbidden || (
    <div data-pages-list="" className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-col gap-1">
        <div className="flex min-h-11 items-center justify-between gap-2 md:min-h-9">
          <h2 className="flex items-center gap-2 text-lg font-bold">
            <FileText aria-hidden className="size-5 text-muted" />
            Halaman
          </h2>
          {drawerOpen ? (
            <button
              type="button"
              aria-label="Tutup"
              onClick={() => setDrawerOn(null)}
              className="inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-bg md:size-9"
            >
              <X aria-hidden className="size-4" />
            </button>
          ) : (
            filled && newButton
          )}
        </div>
        {!drawerOpen && (
          <p className="text-sm text-muted">
            {general ? "Catatan rapat, tutorial, dan pengumuman untuk semua anggota." : "Catatan rapat, spesifikasi, dan panduan tim."} Diedit bersama secara langsung.
          </p>
        )}
      </header>
      {drawerOpen && filled && newButton}
      {!loaded ? (
        failed ? (
          loadFailed
        ) : (
          <ListSkeleton />
        )
      ) : !filled ? (
        <EmptyState icon={FileText} text={`Belum ada halaman. Tulis catatan rapat, ${general ? "tutorial, atau pengumuman" : "spesifikasi, atau panduan tim"} di sini.`} action={newButton} role="status" />
      ) : (
        <>
          <div className={cn("relative", !split && !inDrawer && "md:max-w-sm")}>
            <label htmlFor={searchId} className="sr-only">
              Cari halaman
            </label>
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input
              id={searchId}
              type="search"
              data-pages-search=""
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Cari halaman"
              autoComplete="off"
              className="min-h-11 w-full rounded-control border border-border-strong bg-surface pl-9 pr-3 text-base text-text transition-colors duration-150 ease-out placeholder:text-muted hover:border-muted md:min-h-9"
            />
          </div>
          <div aria-busy={state.resyncing || undefined} className={cn(state.resyncing && "opacity-60")}>
            {shown.length === 0 ? (
              <EmptyState icon={SearchX} text={`Tidak ada halaman berjudul "${q}". Cari isi halaman lewat ${phone ? "ikon cari di atas" : "Ctrl K"}.`} role="status" />
            ) : (
              <PageTree
                nodes={shown}
                members={members}
                openBy={openBy}
                collapsed={collapsed}
                searching={q !== ""}
                selectedId={openId}
                base={base}
                writable={!archived}
                me={me}
                now={now}
                actions={actions}
              />
            )}
          </div>
        </>
      )}
      {trashed > 0 && (
        <Link
          href={`${base}/trash`}
          onNavigate={() => setDrawerOn(null)}
          aria-current={openId === "trash" ? "page" : undefined}
          className="inline-flex min-h-11 items-center gap-2 self-start rounded-control px-3 text-sm font-semibold text-muted hover:text-text aria-[current=page]:text-accent-text md:min-h-9"
        >
          <Trash2 aria-hidden className="size-4" />
          Sampah ({trashed})
        </Link>
      )}
    </div>
  );

  return (
    <div data-fills={split || undefined} className={cn("flex flex-col gap-4", split && "md:min-h-0 md:flex-1")}>
      <div className={cn(split && "grid min-h-0 flex-1 grid-cols-[280px_minmax(0,1fr)] gap-6")}>
        {/* The scrolling columns keep 4 px around them for the focus rings. Keyed: the content beside them keeps its place whether the list is on screen or not. */}
        {split ? (
          <aside key="list" aria-label="Daftar halaman" className="-m-1 min-h-0 overflow-y-auto p-1">
            {list}
          </aside>
        ) : (
          openId === null && <div key="list">{list}</div>
        )}
        {openId !== null ? (
          <div key="content" className={cn("flex min-w-0 flex-col gap-3", split && "-m-1 min-h-0 overflow-y-auto p-1")}>
            {phone && (
              <Link href={base} className="-ml-2 inline-flex min-h-11 items-center gap-1 self-start rounded-control px-2 text-base font-semibold text-accent-text">
                <ChevronLeft aria-hidden className="size-4" />
                Halaman
              </Link>
            )}
            {inDrawer && (
              <Button variant="secondary" onClick={() => setDrawerOn(openId)} className="self-start">
                <PanelLeftOpen aria-hidden className="size-4" />
                Daftar halaman
              </Button>
            )}
            {/* The list is not on screen to say it (phone, drawer). */}
            {failed && !split && !drawerOpen && loadFailed}
            <PagesShellContext.Provider value={shell}>{children}</PagesShellContext.Provider>
          </div>
        ) : (
          split && (
            <EmptyState
              key="hint"
              icon={FileText}
              text={archived ? "Pilih halaman di kiri." : "Pilih halaman di kiri, atau buat yang baru."}
              action={archived ? undefined : <NewPageButton variant="secondary" onCreate={() => void create(null)} busy={creating} />}
              className="min-h-48 justify-center"
            />
          )
        )}
      </div>

      <Dialog
        open={drawerOpen}
        onOpenChange={(o) => !o && setDrawerOn(null)}
        title="Daftar halaman"
        variant="drawer"
        hideTitle
        // A page opened from the drawer takes the focus itself when it is new; do not take it back.
        onCloseAutoFocus={(e) => {
          if (document.activeElement && document.activeElement !== document.body) e.preventDefault();
        }}
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-3">{drawerOpen && list}</div>
      </Dialog>

      {movingPage && <MovePageDialog page={movingPage} tree={tree} me={me} onMove={(parentId) => changeParent(movingPage, parentId)} onClose={() => setMoving(null)} />}
      {deletingPage && (
        <DeletePageDialog
          page={deletingPage}
          subPages={deletingSubs.length}
          people={openBy.get(deletingPage.id) ?? []}
          subPeople={[...new Set(deletingSubs.flatMap((p) => openBy.get(p.id) ?? []))]}
          onConfirm={() => void remove(deletingPage, deleting!.focusBack)}
          onClose={() => setDeleting(null)}
          returnFocus={() => focusPageSoon(deleting!.focusBack, ANY_NEW_BUTTON)}
        />
      )}
      <p role="status" data-pages-announce="" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
