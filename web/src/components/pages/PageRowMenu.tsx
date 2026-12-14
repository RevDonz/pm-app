"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ArrowDown, ArrowUp, FilePlus2, FolderInput, MoreHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/components/ui/cn";
import { pageTitle } from "@/lib/pages";
import type { PageMeta } from "@/lib/types";
import type { PageTreeActions } from "./PageTree";

export const DELETE_HELP = "Hanya pembuat halaman atau admin yang bisa menghapusnya.";
const ADD_SUB_HELP = "Halaman ini publik: hanya pembuatnya atau admin yang bisa menambah sub-halaman.";

const itemClass = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold outline-none md:min-h-9";
const plain = "text-text data-[highlighted]:bg-bg";
/** Not Radix's `disabled`: the arrow keys skip a disabled item, and it would drop the focus while the menu stays open. */
const waitingClass = "data-[highlighted]:bg-bg aria-disabled:cursor-not-allowed aria-disabled:text-muted aria-disabled:opacity-60";

export interface PageRowMenuProps {
  page: PageMeta;
  /** A page under another one: it can have no sub-pages of its own (one level, G16). */
  sub: boolean;
  /** Its place among its siblings; null: no reordering (a filtered list). */
  order: { first: boolean; last: boolean } | null;
  canDelete: boolean;
  canAddSub?: boolean;
  actions: PageTreeActions;
}

const triggerClass =
  "relative z-10 inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text md:size-9";

/**
 * ⋯ of a page row. A list can have 1,000 rows and Radix's menu is the costly
 * part of one, so until it is used it is a plain button that looks and reads
 * the same (see MoveMenu); the first press, key or click swaps the real menu
 * in, open.
 */
export function PageRowMenu(props: PageRowMenuProps) {
  const [used, setUsed] = useState(false);
  if (used) return <RealMenu {...props} />;
  return (
    <button
      type="button"
      data-page-menu={props.page.id}
      aria-label={`Aksi lain untuk ${pageTitle(props.page)}`}
      aria-haspopup="menu"
      aria-expanded={false}
      data-state="closed"
      className={triggerClass}
      onPointerDown={(e) => {
        // Like Radix's trigger: the primary button without Ctrl (a macOS right click).
        if (e.button !== 0 || e.ctrlKey) return;
        e.preventDefault();
        setUsed(true);
      }}
      onKeyDown={(e) => {
        if (!["Enter", " ", "ArrowDown"].includes(e.key)) return;
        e.preventDefault();
        setUsed(true);
      }}
      onClick={(e) => {
        if (e.detail === 0) setUsed(true); // no pointer: a screen reader
      }}
    >
      <MoreHorizontal aria-hidden className="size-4" />
    </button>
  );
}

/**
 * The menu: Sub-halaman baru, Pindahkan ke…, Naikkan/Turunkan (the way
 * to reorder without dragging, on phones the only one; the menu stays open so
 * a page can go several places) and Hapus.
 */
function RealMenu({ page, sub, order, canDelete, canAddSub = true, actions }: PageRowMenuProps) {
  const step = (dir: -1 | 1, atEnd: boolean, label: string, Icon: typeof ArrowUp) => (
    <Menu.Item
      aria-disabled={atEnd || undefined}
      onSelect={(e) => {
        e.preventDefault();
        if (!atEnd) actions.shift(page, dir);
      }}
      className={cn(itemClass, waitingClass)}
    >
      <Icon aria-hidden className="size-4 text-muted" />
      {label}
    </Menu.Item>
  );
  return (
    <Menu.Root modal={false} defaultOpen>
      <Menu.Trigger
        data-page-menu={page.id}
        aria-label={`Aksi lain untuk ${pageTitle(page)}`}
        className={triggerClass}
      >
        <MoreHorizontal aria-hidden className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} collisionPadding={8} className="z-[60] min-w-52 max-w-[min(18rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-1 shadow-card">
          {!sub &&
            (canAddSub ? (
              <Menu.Item onSelect={() => actions.addSub(page)} className={cn(itemClass, plain)}>
                <FilePlus2 aria-hidden className="size-4 text-muted" />
                Sub-halaman baru
              </Menu.Item>
            ) : (
              <Menu.Item
                aria-disabled="true"
                onSelect={(e) => e.preventDefault()}
                className="flex min-h-11 cursor-not-allowed items-start gap-2 rounded-control px-3 py-2 text-sm outline-none data-[highlighted]:bg-bg md:min-h-9"
              >
                <FilePlus2 aria-hidden className="mt-0.5 size-4 shrink-0 text-muted/70" />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-semibold text-muted">Sub-halaman baru</span>
                  <span className="text-xs leading-snug text-muted">{ADD_SUB_HELP}</span>
                </span>
              </Menu.Item>
            ))}
          <Menu.Item onSelect={() => actions.openMove(page)} className={cn(itemClass, plain)}>
            <FolderInput aria-hidden className="size-4 text-muted" />
            Pindahkan ke…
          </Menu.Item>
          {order && step(-1, order.first, "Naikkan", ArrowUp)}
          {order && step(1, order.last, "Turunkan", ArrowDown)}
          <Menu.Separator className="my-1 h-px bg-border" />
          {canDelete ? (
            <Menu.Item onSelect={() => actions.remove(page)} className={cn(itemClass, "text-danger data-[highlighted]:bg-danger-bg")}>
              <Trash2 aria-hidden className="size-4" />
              Hapus
            </Menu.Item>
          ) : (
            // Reachable, so its reason can be read (the pattern of Arsipkan in the task menu).
            <Menu.Item
              aria-disabled="true"
              onSelect={(e) => e.preventDefault()}
              className="flex min-h-11 cursor-not-allowed items-start gap-2 rounded-control px-3 py-2 text-sm outline-none data-[highlighted]:bg-bg md:min-h-9"
            >
              <Trash2 aria-hidden className="mt-0.5 size-4 shrink-0 text-muted/70" />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-semibold text-muted">Hapus</span>
                <span className="text-xs leading-snug text-muted">{DELETE_HELP}</span>
              </span>
            </Menu.Item>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
