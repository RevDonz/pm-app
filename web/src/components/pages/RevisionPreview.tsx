"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, Copy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { cn } from "@/components/ui/cn";
import { ApiError } from "@/lib/api";
import { pageText } from "@/lib/pageHistory";
import { fetchRevision } from "@/lib/pages";
import type { Json, Member } from "@/lib/types";

const COPIED = "Isi disalin.";
const COPY_FAILED = "Isi tidak bisa disalin. Pilih teksnya, lalu salin sendiri.";

/** The content, and the renderer with it: it brings the editor's schema (~160 KB), and one that does not load is a failure to open too. */
async function load(id: string) {
  const [{ content }, { PageContent }] = await Promise.all([fetchRevision(id), import("./PageContent")]);
  return { content, PageContent };
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false; // refused, or no clipboard at all (plain http)
  }
}

export interface RevisionPreviewProps {
  id: string;
  /** "Sel 15 Des, 14.00 · Budi, Sari" */
  label: string;
  /** Memoised: PageContent draws again when it changes. */
  members: Map<string, Member>;
  /** Back to the list; `gone`: the revision is not there any more. */
  onBack: (gone: boolean) => void;
}

/** One revision, read-only (PageContent, the strict schema), to copy from. */
export function RevisionPreview({ id, label, members, onBack }: RevisionPreviewProps) {
  // A revision never changes.
  const rev = useQuery({ queryKey: ["page-revision", id], queryFn: () => load(id), staleTime: Infinity });
  const text = useMemo(() => (rev.data ? pageText(rev.data.content as Json | null, members) : ""), [rev.data, members]);
  const gone = rev.error instanceof ApiError && rev.error.status === 404;
  const [said, setSaid] = useState<{ ok: boolean } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const PageContent = rev.data?.PageContent;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <button
          type="button"
          onClick={() => onBack(gone)}
          className="-ml-2 inline-flex min-h-11 items-center gap-1 self-start rounded-control px-2 text-base font-semibold text-accent-text hover:bg-bg md:min-h-9 md:text-sm"
        >
          <ChevronLeft aria-hidden className="size-4" />
          Riwayat
        </button>
        <h3 ref={heading} tabIndex={-1} style={{ outline: "none" }} className="break-words text-base font-semibold">
          {label}
        </h3>
      </div>
      {rev.isError && !rev.data ? (
        <LoadFailed title="Revisi tidak bisa dibuka." hint={gone ? "Revisi ini sudah tidak ada." : undefined} onRetry={() => void rev.refetch()} busy={rev.isFetching} level={4} />
      ) : (
        <>
          {text && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button
                variant="secondary"
                onClick={() => {
                  setSaid(null);
                  void copyText(text).then((ok) => setSaid({ ok }));
                }}
              >
                <Copy aria-hidden className="size-4" />
                Salin isi sebagai teks
              </Button>
              <p role="status" className={cn("text-sm font-semibold", said?.ok === false ? "text-danger" : "text-muted")}>
                {said && (said.ok ? COPIED : COPY_FAILED)}
              </p>
            </div>
          )}
          {/* Focusable: a long revision must scroll from the keyboard too. */}
          <div
            data-revision-content={PageContent ? "" : undefined}
            tabIndex={PageContent ? 0 : undefined}
            role={PageContent ? "group" : undefined}
            aria-label={PageContent ? "Isi halaman" : undefined}
            className="min-h-0 flex-1 overflow-y-auto rounded-card border border-border p-4"
          >
            {!PageContent ? (
              <div role="status" aria-busy="true" className="flex flex-col gap-3">
                <span className="sr-only">Memuat revisi…</span>
                {["w-11/12", "w-full", "w-4/5", "w-10/12", "w-2/3"].map((w) => (
                  <div key={w} data-skeleton-row="" className={w}>
                    <Skeleton className="h-4 rounded-control" />
                  </div>
                ))}
              </div>
            ) : text ? (
              <PageContent content={rev.data!.content} members={members} />
            ) : (
              <p className="text-base text-muted">Halaman masih kosong saat itu.</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
