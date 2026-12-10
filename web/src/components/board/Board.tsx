"use client";

import { useMemo, useRef, useState } from "react";
import { compareItems, sortedStatuses } from "@/lib/board";
import type { Item, Member, Status } from "@/lib/types";
import { useNow } from "@/lib/useNow";
import { Column } from "./Column";
import { useNewTaskHotkey } from "./QuickAdd";

export interface BoardProps {
  statuses: Status[];
  items: Map<string, Item>;
  members: Member[];
  hrefFor: (item: Item) => string;
  onQuickAdd: (text: string, statusId: string) => Promise<string | null>;
  quickAddDisabled: boolean;
}

export const EMPTY_PROJECT_TEXT = "Belum ada task. Ketik judul lalu Enter untuk mulai ✨";

export function Board({ statuses, items, members, hrefFor, onQuickAdd, quickAddDisabled }: BoardProps) {
  const now = useNow();
  const ordered = useMemo(() => sortedStatuses(statuses), [statuses]);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const byStatus = useMemo(() => {
    const m = new Map<string, Item[]>();
    for (const it of items.values()) {
      const list = m.get(it.status_id);
      if (list) list.push(it);
      else m.set(it.status_id, [it]);
    }
    for (const list of m.values()) list.sort(compareItems);
    return m;
  }, [items]);

  // "Dibatalkan" starts collapsed.
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const firstUnstarted = ordered.find((s) => s.category === "unstarted");
  useNewTaskHotkey(() => (firstUnstarted ? (inputs.current.get(firstUnstarted.id) ?? null) : null));

  const projectEmpty = items.size === 0;

  return (
    <div className="flex flex-col gap-3">
      {projectEmpty && (
        <p className="rounded-card border border-dashed border-border-strong bg-surface px-4 py-3 text-base text-text">{EMPTY_PROJECT_TEXT}</p>
      )}
      <div className="flex items-start gap-3 overflow-x-auto pb-4">
        {ordered.map((s) => {
          const collapsible = s.category === "cancelled";
          const collapsed = collapsible && !open[s.id];
          return (
            <Column
              key={s.id}
              status={s}
              items={byStatus.get(s.id) ?? []}
              members={members}
              memberMap={memberMap}
              now={now}
              hrefFor={hrefFor}
              onQuickAdd={onQuickAdd}
              quickAddDisabled={quickAddDisabled}
              quickAddRef={(el) => {
                if (el) inputs.current.set(s.id, el);
                else inputs.current.delete(s.id);
              }}
              collapsed={collapsed}
              onToggle={collapsible ? () => setOpen((o) => ({ ...o, [s.id]: !o[s.id] })) : undefined}
            />
          );
        })}
      </div>
    </div>
  );
}
