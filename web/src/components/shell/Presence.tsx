"use client";

import { useSocketStatus, usePresence } from "@/lib/sync/socket";
import type { Member } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { Avatar } from "@/components/ui/Avatar";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/components/ui/cn";

const MAX_SHOWN = 5;

/**
 * Who else is in the project (or, with `itemId`, has that task open). The
 * online dot turns grey while the socket reconnects (spec §6.5).
 */
export function Presence({ projectId, members, itemId }: { projectId: string; members: Member[]; itemId?: string }) {
  const me = useUser();
  const users = usePresence(projectId);
  const online = useSocketStatus() === "connected";

  const seen = new Set<string>();
  const people: Member[] = [];
  for (const u of users) {
    if (u.user_id === me.id || seen.has(u.user_id)) continue;
    if (itemId !== undefined && u.item_id !== itemId) continue;
    seen.add(u.user_id);
    const m = members.find((x) => x.id === u.user_id);
    if (m) people.push(m);
  }
  if (people.length === 0) return null;

  const shown = people.slice(0, MAX_SHOWN);
  const more = people.length - shown.length;
  const state = online ? "online" : "menyambung ulang…";

  return (
    <ul aria-label={itemId ? "Juga membuka task ini" : "Sedang di proyek ini"} className="flex items-center -space-x-1">
      {shown.map((m) => (
        <li key={m.id}>
          <Tooltip content={`${m.name} · ${state}`}>
            <span tabIndex={0} className="relative inline-flex rounded-full">
              <Avatar name={m.name} color={m.avatar_color} size="sm" className="ring-2 ring-surface" />
              <span
                aria-hidden
                className={cn(
                  "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-white transition-colors",
                  online ? "bg-success" : "bg-muted",
                )}
              />
              <span className="sr-only">({state})</span>
            </span>
          </Tooltip>
        </li>
      ))}
      {more > 0 && (
        <li className="ml-2 text-xs font-semibold text-muted">
          +{more}
          <span className="sr-only"> lainnya</span>
        </li>
      )}
    </ul>
  );
}
