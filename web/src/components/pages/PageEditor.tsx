"use client";

import { Globe } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { publicVia } from "@/lib/pageShare";
import { pagesBase, pageTitle, projectBase, siblingsOf, takeNewPage } from "@/lib/pages";
import { setPagePresence } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import type { PageMeta } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import type { PageExport } from "./CollabEditor";
import { EditorBoundary } from "./EditorBoundary";
import { PageMenu } from "./PageMenu";
import { PageTextSkeleton } from "./PageTextSkeleton";
import { PageTitleInput } from "./PageTitleInput";
import { ShareDialog } from "./ShareDialog";
import { usePagesShell } from "./pagesShellContext";
import { focusPageSoon } from "./usePageActions";

// TipTap, Yjs and the provider: only for who opens a page.
const CollabEditor = dynamic(() => import("./CollabEditor"), { ssr: false, loading: () => <PageTextSkeleton /> });
// Its preview draws with the page schema (TipTap): a chunk for who opens it.
const PageHistorySheet = dynamic(() => import("./PageHistorySheet").then((m) => m.PageHistorySheet), { ssr: false });

/** The ⋯ of the open page: it gets the focus back from what its menu opened. */
const PAGE_MENU = "[data-page-actions]";
const SHARE_BUTTON = "[data-page-share]";

const titleIn = (page: HTMLElement | null, stored: string) => pageTitle({ title: page?.querySelector<HTMLTextAreaElement>("[data-page-title]")?.value ?? stored });

/**
 * An open page (spec §5.6.9): where it is, its title, its ⋯ menu, and below them the text (CollabEditor). Give
 * it the page's id as `key`: every page has its own document and connection.
 */
export function PageEditor({ pageId }: { pageId: string }) {
  const project = useRouteProject();
  const archived = useRouteArchived();
  const { pages, members: memberList, project: loaded, status, sync } = useProject(project.id);
  const me = useUser();
  const { askDelete } = usePagesShell();
  const [history, setHistory] = useState(false);
  // Where the focus goes when the share dialog closes; null: it is closed.
  const [sharing, setSharing] = useState<string | null>(null);
  const members = useMemo(() => new Map(memberList.map((m) => [m.id, m])), [memberList]);
  const projectHref = projectBase(project.key);
  const listHref = pagesBase(project.key);

  const page = pages.get(pageId);
  // Deleted while it was open: what is on screen stays, under the dialog that says so.
  const [seen, setSeen] = useState<PageMeta | null>(null);
  if (page && page !== seen) setSeen(page);
  const shown = page ?? seen;
  const parent = shown?.parent_id ? pages.get(shown.parent_id) : undefined;

  // Who has the page open, for the list. Not any more once it is deleted, also while the dialog shows.
  const known = page !== undefined;
  // Gone with the page: it may not come back by itself when the page is restored.
  if (history && !known) setHistory(false);
  if (sharing !== null && !known) setSharing(null);
  useEffect(() => {
    if (!known) return;
    setPagePresence(project.id, pageId);
    return () => setPagePresence(project.id, null);
  }, [project.id, pageId, known]);

  // The title field is there only once the project has loaded: from the sidebar the new page can be known first.
  const titled = known && loaded !== null;
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // A frame later: after a closing menu or drawer has given its focus back. (takeNewPage inside it: an effect that
    // is run twice, as in development, cancels the first frame.) A page just made gets the focus in its title; one
    // that opened where the list was (on a phone the followed link is gone) at its start, without a keyboard.
    const f = requestAnimationFrame(() => {
      if (titled && takeNewPage(pageId)) root.current?.querySelector<HTMLElement>("[data-page-title]")?.focus();
      else if (!document.activeElement || document.activeElement === document.body) heading.current?.focus();
    });
    return () => cancelAnimationFrame(f);
  }, [pageId, titled]);
  const toText = useCallback(() => root.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus(), []);

  // Export takes what is on screen: the title field may hold a title that is not saved yet.
  const [exporter, setExporter] = useState<PageExport | null>(null);
  const storedTitle = shown?.title ?? "";
  useEffect(() => {
    if (!exporter) return;
    const draw = () => exporter.preparePrint(titleIn(root.current, storedTitle));
    window.addEventListener("beforeprint", draw);
    return () => window.removeEventListener("beforeprint", draw);
  }, [exporter, storedTitle]);

  if (loaded === null) {
    if (status === "error") return null; // PagesShell says so, with Coba lagi
    return (
      <div className="flex w-full max-w-[760px] flex-col gap-4 xl:mx-auto">
        <Skeleton className="h-8 w-64 max-w-full rounded-control" />
        <PageTextSkeleton />
      </div>
    );
  }
  if (!shown) {
    return (
      <div className="flex w-full max-w-[760px] flex-col gap-4 xl:mx-auto">
        <h2 ref={heading} tabIndex={-1} style={{ outline: "none" }} className="text-2xl font-bold">
          Halaman tidak ditemukan.
        </h2>
        <Link href={listHref} className="inline-flex min-h-11 items-center self-start font-semibold text-accent-text underline">
          Kembali ke daftar
        </Link>
      </div>
    );
  }

  const title = pageTitle(shown);
  const via = publicVia(shown, parent);
  const canManage = shown.created_by === me.id || me.role === "admin";
  return (
    <article ref={root} aria-labelledby="page-heading" className="flex w-full max-w-[760px] flex-col gap-2 xl:mx-auto">
      <div className="flex min-h-9 items-center gap-2">
        {/* On a phone "‹ Halaman" stands above (PagesShell). */}
        <nav aria-label="Letak halaman" className="min-w-0 flex-1 text-sm text-muted">
          <ol className="flex min-w-0 items-center gap-1.5">
            <li className="shrink-0 max-md:hidden">
              <Link href={listHref} className="rounded-control hover:text-text hover:underline">
                Halaman
              </Link>
            </li>
            {parent && (
              <li className="flex min-w-0 items-center gap-1.5 before:content-['›'] max-md:before:hidden">
                <Link href={`${listHref}/${parent.id}`} className="truncate rounded-control hover:text-text hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center">
                  {pageTitle(parent)}
                </Link>
              </li>
            )}
            <li aria-current="page" className="flex min-w-0 items-center gap-1.5 before:content-['›'] max-md:hidden">
              <span className="truncate">{title}</span>
            </li>
          </ol>
        </nav>
        {known && via && (
          <Chip tone="accent" data-page-public="" title={via === "parent" ? "Publik lewat halaman induk" : "Siapa pun yang punya tautan bisa membaca"} className="shrink-0">
            <Globe aria-hidden className="size-3" />
            Publik
          </Chip>
        )}
        {known && (
          <>
            <Button variant="secondary" data-page-share="" onClick={() => setSharing(SHARE_BUTTON)} className="shrink-0 text-sm">
              Bagikan
            </Button>
            <PageMenu
              onShare={() => setSharing(PAGE_MENU)}
              onHistory={() => setHistory(true)}
              onDelete={archived ? undefined : () => askDelete(shown, PAGE_MENU)}
              canDelete={canManage}
              onExport={
                exporter
                  ? {
                      markdown: () => exporter.markdown(titleIn(root.current, storedTitle)),
                      text: () => exporter.text(titleIn(root.current, storedTitle)),
                      print: () => exporter.print(titleIn(root.current, storedTitle)),
                    }
                  : undefined
              }
            />
          </>
        )}
      </div>
      <h2 id="page-heading" ref={heading} tabIndex={-1} style={{ outline: "none" }} className={archived ? "text-2xl font-bold break-words" : "sr-only"}>
        {title}
      </h2>
      {!archived && <PageTitleInput pageId={pageId} title={shown.title} sync={sync} onEnter={toText} />}
      {/* The browser keeps a failed chunk as failed (offline, or a deploy since this tab was loaded): only a reload gets it. */}
      <EditorBoundary fallback={<LoadFailed title="Halaman tidak bisa dibuka." onRetry={() => window.location.reload()} />}>
        <CollabEditor pageId={pageId} projectId={project.id} projectHref={projectHref} title={title} members={members} me={me} onExport={setExporter} />
      </EditorBoundary>
      {sharing !== null && (
        <ShareDialog
          page={shown}
          parent={parent}
          meId={me.id}
          subPages={siblingsOf(pages.values(), shown.id).length}
          canManage={canManage}
          archived={archived}
          onClose={() => setSharing(null)}
          returnFocus={() => focusPageSoon(sharing)}
        />
      )}
      {history && <PageHistorySheet page={shown} members={members} onClose={() => setHistory(false)} returnFocus={() => focusPageSoon(PAGE_MENU)} />}
    </article>
  );
}
