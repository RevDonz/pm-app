"use client";

import { ChevronRight, FileText, Globe, GripVertical } from "lucide-react";
import Link from "next/link";
import { memo, type HTMLAttributes } from "react";
import { Avatar } from "@/components/ui/Avatar";
import { cn } from "@/components/ui/cn";
import { pageTitle } from "@/lib/pages";
import type { Member, PageMeta } from "@/lib/types";
import { PageRowMenu } from "./PageRowMenu";
import type { PageTreeActions } from "./PageTree";

/** More people than this: "+3". Two leave room for "Diubah …" in the 280 px sidebar. */
const MAX_SHOWN = 2;

/** Who else has the page open, as one image with their names. */
function OpenBy({ people }: { people: Member[] }) {
  const more = people.length - MAX_SHOWN;
  const label = `Sedang dibuka oleh ${people.map((m) => m.name).join(", ")}`;
  return (
    <span data-page-presence="" role="img" aria-label={label} title={label} className="relative z-10 flex shrink-0 items-center -space-x-1.5">
      {people.slice(0, MAX_SHOWN).map((m) => (
        <span key={m.id} aria-hidden className="inline-flex">
          <Avatar name={m.name} color={m.avatar_color} size="sm" className="ring-2 ring-surface" />
        </span>
      ))}
      {more > 0 && (
        <span aria-hidden className="pl-2 text-xs font-semibold text-muted">
          +{more}
        </span>
      )}
    </span>
  );
}

export interface PageRowProps {
  page: PageMeta;
  sub: boolean;
  /** Readable by anyone with a link (its own, or its parent's). */
  isPublic?: boolean;
  href: string;
  selected: boolean;
  /** "Diubah 2 jam lalu oleh Budi" */
  changed: string;
  openBy?: Member[];
  /** Some page of the list has sub-pages: every row keeps room for the ▸. */
  toggleRoom: boolean;
  /** The list id of its sub-pages and whether it is open; absent: it has none. */
  subs?: { id: string; open: boolean };
  writable: boolean;
  first: boolean;
  last: boolean;
  canDelete: boolean;
  /** Under a public page only its creator or an admin adds sub-pages. */
  canAddSub?: boolean;
  /** Reordering is possible; the handle's dnd-kit wiring. */
  sortable: boolean;
  handleRef: (el: HTMLElement | null) => void;
  handleListeners?: HTMLAttributes<HTMLElement>;
  actions: PageTreeActions;
}

/**
 * One page of the list: the whole row opens it (its title is the link). Memoised
 * with plain props, so a colleague's content save, about once a minute per
 * page being written, renders the one row whose "Diubah …" it changes.
 */
export const PageRow = memo(function PageRow({ page, sub, isPublic = false, href, selected, changed, openBy, toggleRoom, subs, writable, first, last, canDelete, canAddSub = true, sortable, handleRef, handleListeners, actions }: PageRowProps) {
  const title = pageTitle(page);
  return (
    <div
      data-page-row={page.id}
      className={cn(
        "group/row relative flex items-center gap-1.5 py-2 pr-1 transition-colors duration-150 ease-out hover:bg-bg",
        // The left edge holds the drag handle (md+). A sub-page starts past its page's title.
        sub ? "pl-16" : toggleRoom ? "pl-2 md:pl-4" : "pl-4 md:pl-5",
        selected && "bg-accent/10 shadow-[inset_3px_0_0_var(--accent)] hover:bg-accent/10",
      )}
    >
      {sortable && (
        // For the pointer only: the keyboard and screen readers reorder with Naikkan/Turunkan in ⋯.
        <span
          ref={handleRef}
          {...handleListeners}
          aria-hidden
          data-page-drag=""
          className={cn(
            "absolute inset-y-0 z-10 flex w-5 cursor-grab touch-none items-center justify-center text-muted hover:text-text active:cursor-grabbing max-md:hidden",
            sub ? "left-10" : "left-0",
            "[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100",
          )}
        >
          <GripVertical className="size-4" />
        </span>
      )}
      {toggleRoom &&
        !sub &&
        (subs ? (
          <button
            type="button"
            aria-expanded={subs.open}
            aria-controls={subs.id}
            aria-label={`Sub-halaman ${title}`}
            onClick={() => actions.toggle(page.id)}
            className="relative z-10 -my-1 inline-flex h-11 w-8 shrink-0 items-center justify-center rounded-control text-muted hover:bg-border/60 hover:text-text md:h-9 md:w-6"
          >
            <ChevronRight aria-hidden className={cn("size-4 transition-transform duration-150 ease-out motion-reduce:transition-none", subs.open && "rotate-90")} />
          </button>
        ) : (
          <span aria-hidden className="w-8 shrink-0 md:w-6" />
        ))}
      <FileText aria-hidden className={cn("size-4 shrink-0", selected ? "text-accent-text" : "text-muted")} />
      <div className="min-w-0 flex-1 pl-0.5">
        <Link
          href={href}
          prefetch={false}
          aria-current={selected ? "page" : undefined}
          onNavigate={() => actions.navigated()}
          title={title}
          // The link covers the row (after:), so a tap anywhere opens the page; the controls sit above it.
          className="line-clamp-2 break-words text-base font-semibold leading-snug text-text outline-none after:absolute after:inset-0 after:content-[''] group-hover/row:text-accent-text focus-visible:after:rounded-control focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent"
        >
          {title}
        </Link>
        <div className="flex items-center gap-2">
          {/* Muted text on the selected row's tint is under 4.5:1. */}
          <p title={changed} className={cn("min-w-0 flex-1 truncate text-xs", selected ? "text-text" : "text-muted")}>
            {changed}
          </p>
          {isPublic && (
            <span data-page-public="" className="flex shrink-0 items-center gap-1 text-xs font-semibold text-accent-text">
              <Globe aria-hidden className="size-3" />
              Publik
            </span>
          )}
          {openBy && <OpenBy people={openBy} />}
        </div>
      </div>
      {writable && <PageRowMenu page={page} sub={sub} order={sortable ? { first, last } : null} canDelete={canDelete} canAddSub={canAddSub} actions={actions} />}
    </div>
  );
});
