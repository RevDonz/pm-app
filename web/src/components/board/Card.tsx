"use client";

import { NO_EMAIL_NOTE } from "@/lib/requester";
import { useSortable } from "@dnd-kit/sortable";
import Link from "next/link";
import { memo, type ComponentProps } from "react";
import { requesterLabel } from "@/lib/requesters";
import { daysLeft, emailStatus, TYPE_LABEL } from "@/lib/board";
import type { CardMeta } from "@/lib/subtasks";
import type { Item, Member, Status, StatusCategory } from "@/lib/types";
import { Avatar } from "@/components/ui/Avatar";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { AttachmentsChip, BlockedChip, DueChip, ParentLine, PointsChip, SubtasksChip } from "./MetaChips";
import { MoveMenu } from "./MoveMenu";
import { PriorityChip } from "./PriorityChip";
import { isTempItem } from "./useCreateItem";

const MAX_AVATARS = 3;

export function AssigneeAvatars({ ids, members }: { ids: string[]; members: Map<string, Member> }) {
  const known = ids.map((id) => members.get(id)).filter((m): m is Member => !!m);
  if (known.length === 0) return null;
  const shown = known.slice(0, MAX_AVATARS);
  const more = known.length - shown.length;
  return (
    <span data-meta="avatars" className="flex items-center -space-x-1">
      {shown.map((m) => (
        <Avatar key={m.id} name={m.name} color={m.avatar_color} size="sm" className="ring-2 ring-surface" />
      ))}
      {more > 0 && (
        <span role="img" aria-label={`${more} lainnya`} className="pl-2 text-xs font-semibold text-muted">
          +{more}
        </span>
      )}
    </span>
  );
}

export interface CardProps {
  item: Item;
  category: StatusCategory;
  members: Map<string, Member>;
  /** Link to the detail panel (?item=KEY-N). */
  href: string;
  now: number;
  /** Board order, for the "Pindahkan ke…" menu. */
  statuses: Status[];
  onMoveTo: (item: Item, status: Status) => void;
  /** No dragging or moving: a resync is running or this card has a move in flight. */
  locked: boolean;
  /**
   * Opens the card on a plain click instead of following `href`, so the page can
   * build the URL from its live state (`href` may lag: it leaves out the search text).
   */
  onOpen?: (item: Item) => void;
  /** Diblokir, sub-task progress, parent key (lib/subtasks cardMeta); stable per item while unchanged. */
  meta?: CardMeta;
}

const cardClass = cn(
  "flex flex-col gap-2 rounded-card border border-border bg-surface p-3 shadow-card",
  "transition-colors duration-150 ease-out",
);

type BodyProps = Pick<CardProps, "item" | "category" | "members" | "now" | "meta">;

function CardBody({ item, category, members, now, meta }: BodyProps) {
  const req = item.requester;
  const awaiting = category === "awaiting_confirmation";
  const expires = awaiting ? req?.confirmation?.expires_at : undefined;
  const mail = awaiting ? emailStatus(req?.last_email?.status) : null;
  return (
    <>
      {/* Only this top row makes room for the absolutely positioned MoveMenu (right and height); the title and meta rows use the full width. */}
      <span className="flex flex-wrap items-center gap-1 pr-9 md:min-h-7 max-md:min-h-9 max-md:pr-11">
        <Chip data-meta="type" tone={item.type === "bug" ? "bug" : item.type === "feature" ? "feature" : "neutral"}>
          {TYPE_LABEL[item.type]}
        </Chip>
        <PriorityChip priority={item.priority} />
        {meta?.blocked && <BlockedChip />}
      </span>
      <span className="block break-words text-base font-semibold text-text">{item.title}</span>
      {meta?.parentKey && <ParentLine parentKey={meta.parentKey} className="-mt-1" />}
      {req && (
        <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
          {req.email ? <span>✉️ {requesterLabel(item)}</span> : <span>Pemohon: {req.name}</span>}
          {!req.email && <span>{NO_EMAIL_NOTE}</span>}
          {expires && <span>sisa {daysLeft(expires, now)} hari</span>}
          {mail && <span className={mail.tone === "danger" ? "font-semibold text-danger" : undefined}>{mail.label}</span>}
        </span>
      )}
      {/* Key and metrics on the left, avatars pushed right; a crowded row wraps, the key never breaks. */}
      <span className="flex flex-wrap items-center gap-1">
        <span className="mr-1 whitespace-nowrap text-xs font-semibold text-muted">{item.key}</span>
        <PointsChip points={item.estimate_points} />
        <SubtasksChip progress={meta?.progress} />
        <AttachmentsChip count={item.attachment_count} />
        <DueChip due={item.due_date} />
        <span className="ml-auto">
          <AssigneeAvatars ids={item.assignee_ids} members={members} />
        </span>
      </span>
    </>
  );
}

/** What follows the pointer while dragging (DragOverlay). Not interactive. */
export function CardPreview(props: BodyProps) {
  return (
    <div className={cn(cardClass, "rotate-2 cursor-grabbing border-accent shadow-lg ring-2 ring-accent/30")}>
      <CardBody {...props} />
    </div>
  );
}

/**
 * A card on the board: a link to the detail panel, reachable and activatable by
 * keyboard. Space lifts it (dnd-kit keyboard sensor), arrows move it, Space
 * drops it; Enter still opens the panel. The link itself is the drag handle so
 * its role stays "link".
 *
 * Performance: useSortable re-renders every card whenever the drag context
 * changes (each new "over" during a drag). The card is split so that only this
 * thin wrapper runs then; the face (CardFace) is memoised and re-renders only
 * when its own props change. Both need stable props from Column/Board
 * (listeners are stable as long as the sensors are).
 */
export const Card = memo(function Card({ item, category, members, href, now, statuses, onMoveTo, locked, onOpen, meta }: CardProps) {
  const temp = isTempItem(item);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useSortable({
    id: item.id,
    disabled: temp || locked,
  });

  return (
    <li ref={setNodeRef} data-item-id={item.id} className={cn(isDragging && "opacity-40")}>
      <CardFace
        item={item}
        category={category}
        members={members}
        href={href}
        now={now}
        statuses={statuses}
        onMoveTo={onMoveTo}
        locked={locked}
        onOpen={onOpen}
        meta={meta}
        temp={temp}
        activatorRef={setActivatorNodeRef}
        listeners={listeners}
        // A locked card (resync, archived project) cannot be lifted: it does not announce itself as draggable.
        roleDescription={locked ? undefined : attributes["aria-roledescription"]}
        describedBy={locked ? undefined : attributes["aria-describedby"]}
      />
    </li>
  );
});

interface CardFaceProps extends CardProps {
  temp: boolean;
  activatorRef: (el: HTMLElement | null) => void;
  listeners: ReturnType<typeof useSortable>["listeners"];
  roleDescription: string | undefined;
  describedBy: string | undefined;
}

const CardFace = memo(function CardFace({
  item,
  category,
  members,
  href,
  now,
  statuses,
  onMoveTo,
  locked,
  onOpen,
  meta,
  temp,
  activatorRef,
  listeners,
  roleDescription,
  describedBy,
}: CardFaceProps) {
  if (temp)
    return (
      <div aria-busy="true" className={cn(cardClass, "opacity-70")}>
        <CardBody item={item} category={category} members={members} now={now} meta={meta} />
      </div>
    );
  return (
    <div className="group relative rounded-card">
      <Link
        ref={activatorRef as ComponentProps<typeof Link>["ref"]}
        href={href}
        scroll={false}
        // Same page, another ?item=: nothing to prefetch, and a prefetch observer per card made mounting a
        // column of cards (a filter change) slower.
        prefetch={false}
        onNavigate={
          onOpen &&
          ((e) => {
            e.preventDefault();
            onOpen(item);
          })
        }
        draggable={false}
        aria-roledescription={roleDescription}
        aria-describedby={describedBy}
        {...listeners}
        className={cn(cardClass, "block space-y-2 hover:border-border-strong md:cursor-grab md:active:cursor-grabbing", "[-webkit-touch-callout:none] max-md:select-none")}
      >
        <CardBody item={item} category={category} members={members} now={now} meta={meta} />
      </Link>
      <MoveMenu
        item={item}
        statuses={statuses}
        disabled={locked}
        onSelect={(s) => onMoveTo(item, s)}
        className="absolute right-1 top-1"
        revealOnHover
      />
    </div>
  );
});
