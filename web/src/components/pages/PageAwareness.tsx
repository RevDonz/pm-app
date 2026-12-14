"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Avatar } from "@/components/ui/Avatar";
import { Tooltip } from "@/components/ui/Tooltip";
import type { Member } from "@/lib/types";
import type { PageProvider } from "./pageProvider";

const MAX_SHOWN = 3;

/**
 * Who else has the page open: three faces and "+n". Of the awareness state only the user's id counts; collab
 * checks it against the connection, names and colours come from the member list.
 */
export function PageAwareness({ provider, members, myUserId }: { provider: PageProvider | null; members: ReadonlyMap<string, Member>; myUserId: string }) {
  const awareness = provider?.awareness ?? null;
  const subscribe = useCallback(
    (changed: () => void) => {
      awareness?.on("change", changed);
      return () => awareness?.off("change", changed);
    },
    [awareness],
  );
  // A string, so moving carets do not draw this again.
  const ids = useSyncExternalStore(
    subscribe,
    () => {
      const seen = new Set<string>();
      for (const state of awareness?.getStates().values() ?? []) {
        const id: unknown = (state as { user?: { id?: unknown } | null }).user?.id;
        if (typeof id === "string" && id !== myUserId) seen.add(id);
      }
      return [...seen].sort().join();
    },
    () => "",
  );
  const people = useMemo(() => ids.split(",").flatMap((id) => members.get(id) ?? []), [ids, members]);
  if (people.length === 0) return null;
  const more = people.length - MAX_SHOWN;
  return (
    <ul aria-label="Juga membuka halaman ini" data-page-people="" className="flex shrink-0 items-center -space-x-1">
      {people.slice(0, MAX_SHOWN).map((m) => (
        <li key={m.id}>
          <Tooltip content={m.name}>
            <span tabIndex={0} className="inline-flex rounded-full">
              <Avatar name={m.name} color={m.avatar_color} size="sm" className="ring-2 ring-surface" />
            </span>
          </Tooltip>
        </li>
      ))}
      {more > 0 && (
        <li className="pl-2 text-xs font-semibold text-muted">
          <Tooltip content={people.slice(MAX_SHOWN).map((m) => m.name).join(", ")}>
            <span tabIndex={0} className="rounded-control">
              +{more}
              <span className="sr-only"> lainnya: {people.slice(MAX_SHOWN).map((m) => m.name).join(", ")}</span>
            </span>
          </Tooltip>
        </li>
      )}
    </ul>
  );
}
