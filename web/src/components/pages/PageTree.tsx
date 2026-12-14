"use client";

import { DndContext, MouseSensor, TouchSensor, useSensor, useSensors, type Announcements, type CollisionDetection, type DragEndEvent, type Modifier } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { memo, useCallback, useMemo } from "react";
import { cn } from "@/components/ui/cn";
import { changedText, mayPlaceUnder, pageTitle, type PageNode } from "@/lib/pages";
import type { Member, PageMeta } from "@/lib/types";
import { PageRow } from "./PageRow";

/** What the rows can ask for. Stable functions (see PageRow). */
export interface PageTreeActions {
  addSub(page: PageMeta): void;
  openMove(page: PageMeta): void;
  /** One place up or down among its siblings. */
  shift(page: PageMeta, dir: -1 | 1): void;
  /** Dropped on a sibling: it takes that one's place. */
  reorder(pageId: string, overId: string): void;
  remove(page: PageMeta): void;
  /** Opens or closes its sub-pages. */
  toggle(pageId: string): void;
  /** A page link was followed. */
  navigated(): void;
}

/** Same for every row; one memoised object. */
interface Shared {
  members: ReadonlyMap<string, Member>;
  /** Other people with the page open, by page id. */
  openBy: ReadonlyMap<string, Member[]>;
  collapsed: ReadonlySet<string>;
  /** The list is filtered: every match shows, and there is no reordering (the neighbours are hidden). */
  searching: boolean;
  selectedId: string | null;
  /** "/p/KEY/pages" */
  base: string;
  /** False in an archived project: no ⋯ and no dragging. */
  writable: boolean;
  me: { id: string; admin: boolean };
  now: number;
  actions: PageTreeActions;
}

export interface PageTreeProps extends Shared {
  nodes: PageNode[];
}

// Module constants: new sensor options would give every row new drag listeners.
const MOUSE = { activationConstraint: { distance: 4 } };
const TOUCH = { activationConstraint: { delay: 200, tolerance: 6 } };
const VERTICAL: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];
// The handle is for the pointer; what happened is said by the list's own live region (Naikkan/Turunkan too).
const silent = () => undefined;
const ACCESSIBILITY: { announcements: Announcements; screenReaderInstructions: { draggable: string } } = {
  announcements: { onDragStart: silent, onDragOver: silent, onDragEnd: silent, onDragCancel: silent },
  screenReaderInstructions: { draggable: "" },
};

/** The sibling whose place the pointer is in, else the nearest one. A page's place includes its sub-pages. */
export function overSibling(rects: { id: string; top: number; bottom: number }[], y: number): string | null {
  let best: { id: string; d: number } | null = null;
  for (const r of rects) {
    const d = y < r.top ? r.top - y : y >= r.bottom ? y - r.bottom + 1 : 0;
    if (!best || d < best.d) best = { id: r.id, d };
  }
  return best?.id ?? null;
}

/** Pages are only sorted among their siblings (Pindahkan ke… changes the parent). */
const siblingsOnly: CollisionDetection = ({ active, droppableContainers, droppableRects, pointerCoordinates, collisionRect }) => {
  const parent = active.data.current?.parent;
  const rects = droppableContainers.flatMap((d) => {
    const r = droppableRects.get(d.id);
    return r && d.data.current?.parent === parent ? [{ id: String(d.id), top: r.top, bottom: r.bottom }] : [];
  });
  const id = overSibling(rects, pointerCoordinates?.y ?? collisionRect.top + collisionRect.height / 2);
  return id === null ? [] : [{ id }];
};

/** The ids as an array that only changes when they do (SortableContext hands it to every row). */
function useIds(pages: PageMeta[]): string[] {
  const key = pages.map((p) => p.id).join(",");
  return useMemo(() => (key ? key.split(",") : []), [key]);
}

/**
 * The page list: a one-level tree as nested lists. Dragging a row's handle
 * sorts it among its siblings; everything else is in its ⋯.
 */
export const PageTree = memo(function PageTree({ nodes, members, openBy, collapsed, searching, selectedId, base, writable, me, now, actions }: PageTreeProps) {
  const sensors = useSensors(useSensor(MouseSensor, MOUSE), useSensor(TouchSensor, TOUCH));
  const shared = useMemo<Shared>(
    () => ({ members, openBy, collapsed, searching, selectedId, base, writable, me, now, actions }),
    [members, openBy, collapsed, searching, selectedId, base, writable, me, now, actions],
  );
  const ids = useIds(nodes.map((n) => n.page));
  const toggleRoom = nodes.some((n) => n.children.length > 0);
  const onDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (over && active.id !== over.id) actions.reorder(String(active.id), String(over.id));
    },
    [actions],
  );
  return (
    <DndContext sensors={sensors} collisionDetection={siblingsOnly} modifiers={VERTICAL} onDragEnd={onDragEnd} accessibility={ACCESSIBILITY}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul aria-label="Daftar halaman" className="rounded-card border border-border bg-surface">
          {nodes.map((n, i) => (
            <Branch key={n.page.id} page={n.page} subPages={n.children} toggleRoom={toggleRoom} first={i === 0} last={i === nodes.length - 1} shared={shared} />
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
});

interface BranchProps {
  page: PageMeta;
  subPages: PageMeta[];
  sub?: boolean;
  /** Its parent page has a public link, which takes it along. */
  parentPublic?: boolean;
  toggleRoom: boolean;
  first: boolean;
  last: boolean;
  shared: Shared;
}

const NO_PAGES: PageMeta[] = [];

/** The tree is rebuilt for every change of any page: a branch whose own pages are the same objects stays as it is. */
function sameBranch(a: BranchProps, b: BranchProps): boolean {
  return (
    a.page === b.page &&
    a.parentPublic === b.parentPublic &&
    a.toggleRoom === b.toggleRoom &&
    a.first === b.first &&
    a.last === b.last &&
    a.shared === b.shared &&
    a.subPages.length === b.subPages.length &&
    a.subPages.every((p, i) => p === b.subPages[i])
  );
}

/** A page and, for a top-level one, its sub-pages: they move together. */
const Branch = memo(function Branch({ page, subPages, sub = false, parentPublic = false, toggleRoom, first, last, shared }: BranchProps) {
  const { members, openBy, collapsed, searching, selectedId, base, writable, me, now, actions } = shared;
  const sortable = writable && !searching;
  const data = useMemo(() => ({ parent: page.parent_id }), [page.parent_id]);
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: page.id, data, disabled: !sortable });
  const ids = useIds(subPages);
  const open = searching || !collapsed.has(page.id);
  const subsId = `sub-halaman-${page.id}`;
  const hasSubs = subPages.length > 0;
  const subs = useMemo(() => (hasSubs ? { id: subsId, open } : undefined), [hasSubs, subsId, open]);
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "relative bg-surface",
        !sub && "overflow-clip border-b border-border first:rounded-t-card last:rounded-b-card last:border-b-0",
        isDragging && "z-20 rounded-card shadow-lg ring-2 ring-accent/40",
      )}
    >
      <PageRow
        page={page}
        sub={sub}
        isPublic={page.is_public === true || parentPublic}
        href={`${base}/${page.id}`}
        selected={page.id === selectedId}
        changed={changedText(page, members, me.id, now)}
        openBy={openBy.get(page.id)}
        toggleRoom={toggleRoom}
        subs={subs}
        writable={writable}
        first={first}
        last={last}
        canDelete={me.admin || page.created_by === me.id}
        canAddSub={mayPlaceUnder(page, me)}
        sortable={sortable}
        handleRef={setActivatorNodeRef}
        handleListeners={listeners}
        actions={actions}
      />
      {hasSubs && (
        <ul id={subsId} aria-label={`Sub-halaman ${pageTitle(page)}`} hidden={!open} className="pb-1">
          {open && (
            <SortableContext items={ids} strategy={verticalListSortingStrategy}>
              {subPages.map((p, i) => (
                <Branch key={p.id} page={p} subPages={NO_PAGES} sub parentPublic={page.is_public === true} toggleRoom={toggleRoom} first={i === 0} last={i === subPages.length - 1} shared={shared} />
              ))}
            </SortableContext>
          )}
        </ul>
      )}
    </li>
  );
}, sameBranch);
