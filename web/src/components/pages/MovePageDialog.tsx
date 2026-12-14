"use client";

import { CornerDownRight, FileText, Globe } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/components/ui/cn";
import { moveTargets, pageTitle, type MoveTarget, type PageNode, type Viewer } from "@/lib/pages";
import type { PageMeta } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { focusPageSoon, menuSelector } from "./usePageActions";

export interface MovePageDialogProps {
  page: PageMeta;
  tree: PageNode[];
  me: Viewer;
  onMove: (parentId: string | null) => void;
  onClose: () => void;
}

/**
 * "Pindahkan ke…": the top level and the pages it can go under; choosing one moves it, last there. Under a public
 * page it asks first. A full screen on phones.
 */
export function MovePageDialog({ page, tree, me, onMove, onClose }: MovePageDialogProps) {
  const phone = useMediaQuery("(max-width: 767px)");
  const targets = moveTargets(page, tree, me);
  // A public page chosen, waiting for the yes.
  const [asking, setAsking] = useState<MoveTarget | null>(null);
  const blocked = targets.some((t) => t.blocked);
  // Somebody else's page goes under no public page at all: that says it for every blocked target.
  const theirs = !me.admin && page.created_by !== me.id;
  const move = (id: string | null) => {
    onMove(id);
    onClose();
  };
  const hasSubs = tree.some((n) => n.page.id === page.id && n.children.length > 0);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Pindahkan ke…"
      description={pageTitle(page)}
      variant={phone ? "sheet" : "modal"}
      className={phone ? "gap-3 p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))]" : undefined}
      // To the first place it can go, past the one it is in (none: the dialog's own choice).
      onOpenAutoFocus={(e) => {
        const first = (e.currentTarget as HTMLElement).querySelector<HTMLElement>("[data-move-target]:not([aria-disabled])");
        if (!first) return;
        e.preventDefault();
        first.focus();
      }}
      // Opened from a menu that is gone: back to the ⋯ of the page, wherever it is now.
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        focusPageSoon(menuSelector(page.id));
      }}
    >
      {asking ? (
        <div className="mt-3 flex min-w-0 flex-col gap-3">
          <p className="font-semibold">Halaman ini akan bisa dibaca publik</p>
          <p className="text-sm break-words text-muted">
            &quot;{asking.label}&quot; dibagikan ke publik: siapa pun yang punya tautannya bisa membaca &quot;{pageTitle(page)}&quot; tanpa masuk.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" autoFocus onClick={() => setAsking(null)}>
              Batal
            </Button>
            <Button onClick={() => move(asking.id)}>Pindahkan</Button>
          </div>
        </div>
      ) : (
        <>
        <ul aria-label="Tujuan" className={cn("-mx-1 flex min-h-0 flex-col overflow-y-auto p-1", !phone && "mt-2 max-h-80")}>
          {targets.map((t) => {
            const here = t.id === page.parent_id;
            const off = here || t.blocked;
            const Icon = t.id === null ? CornerDownRight : FileText;
            return (
              <li key={t.id ?? "top"}>
                <button
                  type="button"
                  data-move-target={t.id ?? ""}
                  aria-disabled={off || undefined}
                  aria-current={here || undefined}
                  onClick={() => {
                    if (off) return;
                    if (t.public) setAsking(t);
                    else move(t.id);
                  }}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2 rounded-control px-3 py-2 text-left text-base font-semibold",
                    off ? "cursor-default text-muted" : "text-text hover:bg-bg",
                  )}
                >
                  <Icon aria-hidden className={cn("size-4 shrink-0 text-muted", t.id === null && "-scale-y-100")} />
                  <span className="min-w-0 flex-1 break-words">{t.label}</span>
                  {t.public && (
                    <span className="flex shrink-0 items-center gap-1 text-xs font-normal text-muted">
                      <Globe aria-hidden className="size-3" />
                      publik
                    </span>
                  )}
                  {here && <span className="shrink-0 text-xs font-normal text-muted">sekarang</span>}
                </button>
              </li>
            );
          })}
        </ul>
        {blocked && (
          <p className={cn("text-sm text-muted", !phone && "mt-2")}>
            {theirs
              ? "Halaman ini dibuat orang lain: hanya pembuatnya atau admin yang bisa memindahkannya ke bawah halaman publik."
              : "Di bawah halaman publik milik orang lain hanya pembuatnya atau admin yang bisa menaruh halaman."}
          </p>
        )}
        {hasSubs && <p className={cn("text-sm text-muted", !phone && "mt-2")}>Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman.</p>}
        </>
      )}
    </Dialog>
  );
}
