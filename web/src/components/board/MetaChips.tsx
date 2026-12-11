import { Ban, ListTree, Paperclip } from "lucide-react";
import { formatDueDate } from "@/lib/board";
import { subtaskChipText, ALL_CANCELLED, type SubtaskProgress } from "@/lib/subtasks";
import { formatDayMonth } from "@/lib/wib";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";

// The meta chips of a card and a List row (spec §5.2), in this order:
// type · priority · Diblokir · points · sub-tasks · attachments · due · avatars.
// Each one carries text or an aria-label (role="img": a short chip on screen, the whole phrase for screen readers).

/** "Diblokir": an outline chip in the danger colour with the Ban icon, never the high-priority fill. */
export function BlockedChip({ className }: { className?: string }) {
  return (
    <span
      data-meta="blocked"
      className={cn(
        "inline-flex items-center gap-1 rounded-chip border border-danger bg-transparent px-2 py-px text-[11px] font-semibold leading-4 text-danger",
        className,
      )}
    >
      <Ban aria-hidden className="size-3" />
      Diblokir
    </span>
  );
}

/** Story points ("3"); 0 is an estimate too. */
export function PointsChip({ points }: { points: number | null | undefined }) {
  if (points === null || points === undefined) return null;
  return (
    <Chip data-meta="points" role="img" aria-label={`Estimasi ${points} poin`} className="tabular-nums">
      {points}
    </Chip>
  );
}

/** ListTree + "2/5" (or "Batal" when every sub-task is cancelled). */
export function SubtasksChip({ progress }: { progress: SubtaskProgress | null | undefined }) {
  if (!progress || !progress.label) return null;
  const label = progress.label === ALL_CANCELLED ? `Sub-task: ${ALL_CANCELLED}` : `Sub-task ${progress.label}`;
  return (
    <Chip data-meta="subtasks" role="img" aria-label={label} className="tabular-nums">
      <ListTree aria-hidden className="size-3" />
      {subtaskChipText(progress)}
    </Chip>
  );
}

/** Paperclip + count, only when there is at least one attachment. */
export function AttachmentsChip({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <Chip data-meta="attachments" role="img" aria-label={`${count} lampiran`} className="tabular-nums">
      <Paperclip aria-hidden className="size-3" />
      {count}
    </Chip>
  );
}

/** "24 Des" on screen, "Tenggat 24 Des 2026" for screen readers. */
export function DueChip({ due }: { due: string | null | undefined }) {
  const day = due ? due.slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return (
    <Chip data-meta="due" role="img" aria-label={`Tenggat ${formatDueDate(day)}`}>
      {formatDayMonth(day)}
    </Chip>
  );
}

/** The small "↳ BIL-140" line under a sub-task's title ("Sub-task dari BIL-140" for screen readers). */
export function ParentLine({ parentKey, className }: { parentKey: string; className?: string }) {
  return (
    <span data-parent-line className={cn("block text-xs font-medium text-muted", className)}>
      <span aria-hidden>↳ </span>
      <span className="sr-only">Sub-task dari </span>
      {parentKey}
    </span>
  );
}
