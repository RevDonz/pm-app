"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronRight, History } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { cn } from "@/components/ui/cn";
import { revisionLabel } from "@/lib/pageHistory";
import { fetchRevisions, pageTitle } from "@/lib/pages";
import type { Member } from "@/lib/types";
import { useNow } from "@/lib/useNow";
import { RevisionPreview } from "./RevisionPreview";

const NOTE =
  "Riwayat menyimpan isi sebelum perubahan, paling sering setiap 10 menit dan setiap kali isi berkurang banyak, selama 30 hari. Untuk mengembalikan isi, salin bagian yang dibutuhkan.";

export interface PageHistorySheetProps {
  page: { id: string; title: string };
  /** For the names in mentions; memoise it (PageContent draws again when it changes). */
  members: Map<string, Member>;
  onClose: () => void;
  /** Puts the focus back once it has closed (the menu item that opened it is gone). */
  returnFocus: () => void;
}

/**
 * "Riwayat" of a page (spec §5.6.9, G26): a side sheet, the full screen on
 * phones. The list of revisions, and one of them read-only in its place. Mount
 * it to open it. Nothing can be restored from here: the user copies.
 */
export function PageHistorySheet({ page, members, onClose, returnFocus }: PageHistorySheetProps) {
  const now = useNow();
  // Asked again each time the sheet opens; gone with it.
  const list = useQuery({ queryKey: ["page-revisions", page.id], queryFn: () => fetchRevisions(page.id), staleTime: 0 });
  const [openId, setOpenId] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<string | null>(null);
  // Back from a preview: the focus goes to the row it came from (which scrolls it into view), else to the list.
  useEffect(() => {
    const was = last.current;
    last.current = openId;
    if (openId !== null || was === null) return;
    const rows = [...box.current!.querySelectorAll<HTMLElement>("[data-revision]")];
    (rows.find((r) => r.dataset.revision === was) ?? box.current!).focus();
  }, [openId]);
  const opened = openId === null ? undefined : list.data?.find((r) => r.id === openId);
  const [label, setLabel] = useState("");

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Riwayat"
      description={pageTitle(page)}
      variant="sheet"
      className="gap-3 break-words p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))] md:p-5"
      onOpenAutoFocus={(e) => {
        // The list is not there yet, and Tutup is a poor first stop.
        e.preventDefault();
        box.current?.focus();
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus();
      }}
    >
      {openId !== null ? (
        <RevisionPreview
          key={openId}
          id={openId}
          label={opened ? revisionLabel(opened, now) : label}
          members={members}
          onBack={(gone) => {
            setOpenId(null);
            if (gone) void list.refetch();
          }}
        />
      ) : (
        <div ref={box} tabIndex={-1} style={{ outline: "none" }} className="-mx-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1">
          <p className="text-sm text-muted">{NOTE}</p>
          {list.data ? (
            list.data.length === 0 ? (
              <EmptyState icon={History} text="Belum ada riwayat. Riwayat pertama disimpan saat halaman diedit lagi setelah 10 menit." role="status" />
            ) : (
              <ul aria-label="Riwayat" className="rounded-card border border-border">
                {list.data.map((r, i) => (
                  <li key={r.id} className="border-b border-border last:border-b-0">
                    <button
                      type="button"
                      data-revision={r.id}
                      onClick={() => {
                        setLabel(revisionLabel(r, now));
                        setOpenId(r.id);
                      }}
                      className={cn(
                        "flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-base font-semibold text-text transition-colors duration-150 ease-out hover:bg-bg",
                        i === 0 && "rounded-t-card",
                        i === list.data.length - 1 && "rounded-b-card",
                      )}
                    >
                      <span className="min-w-0 flex-1 break-words">{revisionLabel(r, now)}</span>
                      <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : list.isError ? (
            <LoadFailed title="Riwayat tidak bisa dimuat." onRetry={() => void list.refetch()} busy={list.isFetching} level={3} />
          ) : (
            <div role="status" aria-busy="true" className="rounded-card border border-border">
              <span className="sr-only">Memuat riwayat…</span>
              {[44, 56, 40, 52, 48].map((w, i) => (
                <div key={i} data-skeleton-row="" aria-hidden className="flex min-h-11 items-center border-b border-border px-3 last:border-b-0">
                  <div style={{ width: `${w}%` }}>
                    <Skeleton className="h-4 rounded-control" />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
