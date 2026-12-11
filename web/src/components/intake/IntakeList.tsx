"use client";

import { RotateCcw } from "lucide-react";
import Link from "next/link";
import { relativeTime } from "@/lib/activity";
import { TYPE_LABEL } from "@/lib/board";
import { intakeChip, type IntakeTab } from "@/lib/intake";
import type { Item, Member } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";

const LIST_NAME: Record<IntakeTab, string> = {
  pending: "Permintaan menunggu",
  snoozed: "Permintaan ditunda",
  declined: "Permintaan ditolak",
};

/** "dicatat 2 jam lalu oleh Budi" (the member who recorded it; "Anda" for yourself). */
export function recordedText(item: Pick<Item, "created_at" | "created_by">, members: Member[], meId: string, now: number): string {
  const who = item.created_by === meId ? "Anda" : (members.find((m) => m.id === item.created_by)?.name ?? "anggota lain");
  return `dicatat ${relativeTime(item.created_at, now)} oleh ${who}`;
}

/** Skeleton rows while the list loads. */
export function IntakeSkeleton({ label = "Memuat permintaan…" }: { label?: string }) {
  return (
    <div role="status" aria-busy="true" className="overflow-hidden rounded-card border border-border bg-surface">
      <span className="sr-only">{label}</span>
      {[68, 52, 60, 44, 56].map((w, i) => (
        <div key={i} aria-hidden data-skeleton-row className="flex flex-col gap-2 border-b border-border px-4 py-3 last:border-b-0">
          <div className="flex items-center gap-2">
            <span className="h-4 w-14 rounded bg-muted/20 motion-safe:animate-pulse" />
            <span className="h-4 rounded bg-muted/20 motion-safe:animate-pulse" style={{ width: `${w}%` }} />
          </div>
          <span className="h-3 w-40 rounded bg-muted/20 motion-safe:animate-pulse" />
        </div>
      ))}
    </div>
  );
}

export interface IntakeListProps {
  tab: IntakeTab;
  rows: Item[];
  members: Member[];
  meId: string;
  now: number;
  /** The request shown in the panel. */
  selectedId?: string | null;
  hrefFor: (item: Item) => string;
  onOpen: (item: Item) => void;
  /** Declined rows: Buka lagi (absent in an archived project). */
  onReopen?: (item: Item) => void;
  reopening?: ReadonlySet<string>;
  /** While the board resyncs: Buka lagi waits. */
  disabled?: boolean;
}

/**
 * The Intake list (spec §5.5): key · type · title, then the requester and
 * "dicatat {relatif} oleh {nama}"; snoozed rows say until when; declined rows
 * offer **Buka lagi**. The whole row opens the request (its title is the link).
 */
export function IntakeList({ tab, rows, members, meId, now, selectedId, hrefFor, onOpen, onReopen, reopening, disabled = false }: IntakeListProps) {
  return (
    <ul aria-label={LIST_NAME[tab]} className="overflow-hidden rounded-card border border-border bg-surface">
      {rows.map((it) => {
        const selected = it.id === selectedId;
        const requester = it.requester?.name || it.requester?.email;
        return (
          <li
            key={it.id}
            data-intake-row={it.key}
            data-item-id={it.id}
            className={cn(
              "relative flex items-start gap-3 border-b border-border px-4 py-3 transition-colors duration-150 ease-out last:border-b-0 hover:bg-bg",
              selected && "bg-accent/10 shadow-[inset_3px_0_0_var(--accent)] hover:bg-accent/10",
            )}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-semibold tabular-nums text-muted">{it.key}</span>
                {it.type !== "task" && <Chip tone={it.type}>{TYPE_LABEL[it.type]}</Chip>}
                {tab === "snoozed" && <Chip>{intakeChip(it)}</Chip>}
              </div>
              <Link
                href={hrefFor(it)}
                scroll={false}
                aria-current={selected ? "true" : undefined}
                onNavigate={(e) => {
                  e.preventDefault();
                  onOpen(it);
                }}
                // The link covers the row (after:), so a tap anywhere opens it; Buka lagi sits above it.
                className="min-w-0 break-words text-base font-semibold text-text outline-none after:absolute after:inset-0 after:content-[''] hover:text-accent-text focus-visible:after:rounded-control focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent"
              >
                {it.title}
              </Link>
              <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-sm text-muted">
                {requester && (
                  <>
                    <span className="min-w-0 truncate" title={it.requester?.email || undefined}>
                      {requester}
                    </span>
                    <span aria-hidden>·</span>
                  </>
                )}
                <span>{recordedText(it, members, meId, now)}</span>
              </p>
            </div>
            {tab === "declined" && onReopen && (
              <Button
                variant="secondary"
                loading={reopening?.has(it.id)}
                disabled={disabled}
                onClick={() => onReopen(it)}
                aria-label={`Buka lagi ${it.key}`}
                className="relative z-10 shrink-0"
              >
                <RotateCcw aria-hidden className="size-4" />
                Buka lagi
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
