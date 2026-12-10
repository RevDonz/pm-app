"use client";

import { useSortable } from "@dnd-kit/sortable";
import Link from "next/link";
import { daysLeft, emailStatus, TYPE_LABEL } from "@/lib/board";
import type { Item, Member, Status, StatusCategory } from "@/lib/types";
import { Avatar } from "@/components/ui/Avatar";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { MoveMenu } from "./MoveMenu";
import { isTempItem } from "./useCreateItem";

const MAX_AVATARS = 3;

export function AssigneeAvatars({ ids, members }: { ids: string[]; members: Map<string, Member> }) {
  const known = ids.map((id) => members.get(id)).filter((m): m is Member => !!m);
  if (known.length === 0) return null;
  const shown = known.slice(0, MAX_AVATARS);
  const more = known.length - shown.length;
  return (
    <span className="flex items-center -space-x-1">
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
}

const cardClass = cn(
  "flex flex-col gap-2 rounded-card border border-border bg-surface p-3 shadow-card",
  "transition-colors duration-150 ease-out",
);

function CardBody({ item, category, members, now }: Pick<CardProps, "item" | "category" | "members" | "now">) {
  const req = item.requester;
  const awaiting = category === "awaiting_confirmation";
  const expires = awaiting ? req?.confirmation?.expires_at : undefined;
  const mail = awaiting ? emailStatus(req?.last_email?.status) : null;
  return (
    <>
      <span className="flex flex-wrap items-center gap-1">
        <Chip tone={item.type === "bug" ? "bug" : item.type === "feature" ? "feature" : "neutral"}>{TYPE_LABEL[item.type]}</Chip>
        {(item.priority === "high" || item.priority === "urgent") && (
          <Chip tone={item.priority === "urgent" ? "bug" : "high"}>{item.priority === "urgent" ? "🔥 Mendesak" : "⬆ Tinggi"}</Chip>
        )}
      </span>
      <span className="block break-words text-base font-semibold text-text">{item.title}</span>
      {req && (
        <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
          <span>✉️ {req.name}</span>
          {expires && <span>sisa {daysLeft(expires, now)} hari</span>}
          {mail && <span className={mail.tone === "danger" ? "font-semibold text-danger" : undefined}>{mail.label}</span>}
        </span>
      )}
      <span className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted">{item.key}</span>
        <AssigneeAvatars ids={item.assignee_ids} members={members} />
      </span>
    </>
  );
}

/** What follows the pointer while dragging (DragOverlay). Not interactive. */
export function CardPreview(props: Pick<CardProps, "item" | "category" | "members" | "now">) {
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
 */
export function Card({ item, category, members, href, now, statuses, onMoveTo, locked }: CardProps) {
  const temp = isTempItem(item);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useSortable({
    id: item.id,
    disabled: temp || locked,
  });

  return (
    <li ref={setNodeRef} data-item-id={item.id} className={cn(isDragging && "opacity-40")}>
      {temp ? (
        <div aria-busy="true" className={cn(cardClass, "opacity-70")}>
          <CardBody item={item} category={category} members={members} now={now} />
        </div>
      ) : (
        <div className="group relative rounded-card">
          <Link
            ref={setActivatorNodeRef}
            href={href}
            scroll={false}
            draggable={false}
            aria-roledescription={attributes["aria-roledescription"]}
            aria-describedby={attributes["aria-describedby"]}
            {...listeners}
            className={cn(cardClass, "block space-y-2 hover:border-border-strong max-md:pr-14 md:cursor-grab md:pr-12 md:active:cursor-grabbing", "[-webkit-touch-callout:none] max-md:select-none")}
          >
            <CardBody item={item} category={category} members={members} now={now} />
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
      )}
    </li>
  );
}
