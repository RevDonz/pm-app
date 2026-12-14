"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronRight, Download, FileDown, FileText, Globe, History, Link2, MoreHorizontal, Printer, Trash2 } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { showSnackbar } from "@/lib/snackbar";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { DELETE_HELP } from "./PageRowMenu";

const itemClass = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold text-text outline-none data-[highlighted]:bg-bg data-[state=open]:bg-bg md:min-h-9";
const contentClass = "z-[60] max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto min-w-52 max-w-[min(18rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-1 shadow-card";

async function copyLink() {
  let text = "Tautan halaman disalin.";
  try {
    await navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}`);
  } catch {
    text = "Gagal menyalin tautan.";
  }
  showSnackbar({ text, focusFallback: "[data-page-actions]" });
}

export interface PageMenuProps {
  /** Opens the public link dialog; without it the entry is not there. */
  onShare?: () => void;
  /** Opens the history (3b T23); without it the entry is not there. */
  onHistory?: () => void;
  /** Asks, then deletes (3b T23); without it the entry is not there. */
  onDelete?: () => void;
  /** The creator or an admin; others read why not. */
  canDelete?: boolean;
  /** This page's title and text as a file or on paper (not its sub-pages); absent while no text is on screen. */
  onExport?: { markdown: () => void; text: () => void; print: () => void };
}

function ExportItems({ onExport }: { onExport: NonNullable<PageMenuProps["onExport"]> }) {
  return (
    <>
      <Menu.Item onSelect={onExport.markdown} className={itemClass}>
        <FileDown aria-hidden className="size-4 text-muted" />
        Markdown (.md)
      </Menu.Item>
      <Menu.Item onSelect={onExport.text} className={itemClass}>
        <FileText aria-hidden className="size-4 text-muted" />
        Teks (.txt)
      </Menu.Item>
      <Menu.Item onSelect={onExport.print} className={itemClass}>
        <Printer aria-hidden className="size-4 text-muted" />
        PDF (cetak)
      </Menu.Item>
    </>
  );
}

/** ⋯ of the open page: Bagikan · Riwayat · Salin tautan · Ekspor · Hapus halaman. */
export function PageMenu({ onShare, onHistory, onDelete, canDelete = true, onExport }: PageMenuProps) {
  // A side submenu would run off a 390 px screen: there the choices are a group of this menu.
  const phone = useMediaQuery("(max-width: 767px)");
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        data-page-actions=""
        aria-label="Aksi halaman"
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text md:size-9"
      >
        <MoreHorizontal aria-hidden className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} collisionPadding={8} className={contentClass}>
          {onShare && (
            <Menu.Item onSelect={onShare} className={itemClass}>
              <Globe aria-hidden className="size-4 text-muted" />
              Bagikan
            </Menu.Item>
          )}
          {onHistory && (
            <Menu.Item onSelect={onHistory} className={itemClass}>
              <History aria-hidden className="size-4 text-muted" />
              Riwayat
            </Menu.Item>
          )}
          <Menu.Item onSelect={() => void copyLink()} className={itemClass}>
            <Link2 aria-hidden className="size-4 text-muted" />
            Salin tautan
          </Menu.Item>
          {onExport &&
            (phone ? (
              <Menu.Group aria-label="Ekspor">
                <Menu.Separator className="my-1 h-px bg-border" />
                <Menu.Label className="flex items-center gap-2 px-3 pb-1 pt-2 text-xs font-semibold text-muted">
                  <Download aria-hidden className="size-4" />
                  Ekspor
                </Menu.Label>
                <ExportItems onExport={onExport} />
              </Menu.Group>
            ) : (
              <Menu.Sub>
                <Menu.SubTrigger className={itemClass}>
                  <Download aria-hidden className="size-4 text-muted" />
                  <span className="flex-1">Ekspor</span>
                  <ChevronRight aria-hidden className="size-4 text-muted" />
                </Menu.SubTrigger>
                <Menu.Portal>
                  <Menu.SubContent sideOffset={4} collisionPadding={8} className={contentClass} aria-label="Ekspor">
                    <ExportItems onExport={onExport} />
                  </Menu.SubContent>
                </Menu.Portal>
              </Menu.Sub>
            ))}
          {onDelete && (
            <>
              <Menu.Separator className="my-1 h-px bg-border" />
              <Menu.Item
                aria-disabled={!canDelete || undefined}
                onSelect={(e) => (canDelete ? onDelete() : e.preventDefault())}
                className={cn(itemClass, canDelete ? "text-danger data-[highlighted]:bg-danger-bg" : "cursor-not-allowed items-start py-2 text-muted")}
              >
                <Trash2 aria-hidden className="size-4 shrink-0" />
                <span className="flex min-w-0 flex-col">
                  Hapus halaman
                  {!canDelete && <span className="text-xs font-normal leading-snug">{DELETE_HELP}</span>}
                </span>
              </Menu.Item>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
