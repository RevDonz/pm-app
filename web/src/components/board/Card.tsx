"use client";

import Link from "next/link";
import { daysLeft, emailStatus, TYPE_LABEL } from "@/lib/board";
import type { Item, Member, StatusCategory } from "@/lib/types";
import { Avatar } from "@/components/ui/Avatar";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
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
        <span className="pl-2 text-xs font-semibold text-muted">
          +{more}
          <span className="sr-only"> lainnya</span>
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
}

/** A card on the board: a link to the detail panel, reachable and activatable by keyboard. */
export function Card({ item, category, members, href, now }: CardProps) {
  const temp = isTempItem(item);
  const req = item.requester;
  const awaiting = category === "awaiting_confirmation";
  const expires = awaiting ? req?.confirmation?.expires_at : undefined;
  const mail = awaiting ? emailStatus(req?.last_email?.status) : null;

  const body = (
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

  const cls = cn(
    "flex flex-col gap-2 rounded-card border border-border bg-surface p-3 shadow-card",
    "transition-colors duration-150 ease-out",
  );

  return (
    <li data-item-id={item.id}>
      {temp ? (
        <div aria-busy="true" className={cn(cls, "opacity-70")}>
          {body}
        </div>
      ) : (
        <Link href={href} scroll={false} className={cn(cls, "block space-y-2 hover:border-border-strong")}>
          {body}
        </Link>
      )}
    </li>
  );
}
