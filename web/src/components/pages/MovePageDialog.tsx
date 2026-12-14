"use client";

import { CornerDownRight, FileText } from "lucide-react";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/components/ui/cn";
import { moveTargets, pageTitle, type PageNode } from "@/lib/pages";
import type { PageMeta } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { focusPageSoon, menuSelector } from "./usePageActions";

/** "Pindahkan ke…": the top level and the pages it can go under; choosing one moves it, last there. A full screen on phones. */
export function MovePageDialog({ page, tree, onMove, onClose }: { page: PageMeta; tree: PageNode[]; onMove: (parentId: string | null) => void; onClose: () => void }) {
  const phone = useMediaQuery("(max-width: 767px)");
  const targets = moveTargets(page, tree);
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
      <ul aria-label="Tujuan" className={cn("-mx-1 flex min-h-0 flex-col overflow-y-auto p-1", !phone && "mt-2 max-h-80")}>
        {targets.map((t) => {
          const here = t.id === page.parent_id;
          const Icon = t.id === null ? CornerDownRight : FileText;
          return (
            <li key={t.id ?? "top"}>
              <button
                type="button"
                data-move-target={t.id ?? ""}
                aria-disabled={here || undefined}
                aria-current={here || undefined}
                onClick={() => {
                  if (here) return;
                  onMove(t.id);
                  onClose();
                }}
                className={cn(
                  "flex min-h-11 w-full items-center gap-2 rounded-control px-3 py-2 text-left text-base font-semibold",
                  here ? "cursor-default text-muted" : "text-text hover:bg-bg",
                )}
              >
                <Icon aria-hidden className={cn("size-4 shrink-0 text-muted", t.id === null && "-scale-y-100")} />
                <span className="min-w-0 flex-1 break-words">{t.label}</span>
                {here && <span className="shrink-0 text-xs font-normal text-muted">sekarang</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {hasSubs && <p className={cn("text-sm text-muted", !phone && "mt-2")}>Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman.</p>}
    </Dialog>
  );
}
