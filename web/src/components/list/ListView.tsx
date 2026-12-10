"use client";

import { ArrowDown, ArrowUp, X } from "lucide-react";
import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { compareItems, formatDueDate, PRIORITY_LABEL, PRIORITY_RANK, sortedStatuses, TYPE_LABEL } from "@/lib/board";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Status } from "@/lib/types";
import { AssigneeAvatars } from "@/components/board/Card";
import { QuickAdd, useNewTaskHotkey } from "@/components/board/QuickAdd";
import { MoveMenu } from "@/components/board/MoveMenu";
import { isTempItem } from "@/components/board/useCreateItem";
import { defaultInterceptor, useMoveItem, type DropInterceptor } from "@/components/board/useMoveItem";
import { EMPTY_PROJECT_TEXT } from "@/components/board/Board";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";

type SortKey = "key" | "title" | "status" | "priority" | "assignees" | "due";
type Dir = "asc" | "desc";

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "key", label: "Kode" },
  { key: "title", label: "Judul" },
  { key: "status", label: "Status" },
  { key: "priority", label: "Prioritas" },
  { key: "assignees", label: "Penanggung jawab" },
  { key: "due", label: "Tenggat" },
];

export interface ListViewProps {
  project: Project;
  sync: ProjectSync;
  statuses: Status[];
  items: Map<string, Item>;
  members: Member[];
  hrefFor: (item: Item) => string;
  onQuickAdd: (text: string, statusId: string | null) => Promise<string | null>;
  quickAddDisabled: boolean;
  /** A reload is in flight: nothing can be moved. */
  resyncing?: boolean;
  dropInterceptor?: DropInterceptor;
}

export function ListView({
  project,
  sync,
  statuses,
  items,
  members,
  hrefFor,
  onQuickAdd,
  quickAddDisabled,
  resyncing = false,
  dropInterceptor = defaultInterceptor,
}: ListViewProps) {
  const { move, pending, error, clearError } = useMoveItem(project, sync, dropInterceptor);
  const [sort, setSort] = useState<{ key: SortKey; dir: Dir } | null>(null);
  const ordered = useMemo(() => sortedStatuses(statuses), [statuses]);
  const statusOf = useMemo(() => new Map(ordered.map((s, i) => [s.id, { s, i }])), [ordered]);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const target = ordered.find((s) => s.category === "unstarted") ?? null;
  const input = useRef<HTMLInputElement | null>(null);
  useNewTaskHotkey(() => input.current);

  const rows = useMemo(() => {
    const list = [...items.values()];
    // Default: the board's own order, column by column.
    list.sort((a, b) => (statusOf.get(a.status_id)?.i ?? 0) - (statusOf.get(b.status_id)?.i ?? 0) || compareItems(a, b));
    if (!sort) return list;
    const firstName = (it: Item) => memberMap.get(it.assignee_ids[0])?.name ?? "";
    const cmp = (a: Item, b: Item): number => {
      switch (sort.key) {
        case "key":
          return a.number - b.number;
        case "title":
          return a.title.localeCompare(b.title, "id");
        case "status":
          return (statusOf.get(a.status_id)?.i ?? 0) - (statusOf.get(b.status_id)?.i ?? 0);
        case "priority":
          return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        case "assignees":
          return firstName(a).localeCompare(firstName(b), "id");
        case "due":
          return (a.due_date ?? "") < (b.due_date ?? "") ? -1 : (a.due_date ?? "") > (b.due_date ?? "") ? 1 : 0;
      }
    };
    const sign = sort.dir === "asc" ? 1 : -1;
    return list.sort((a, b) => {
      // Items without a due date go last in either direction.
      if (sort.key === "due" && (!a.due_date || !b.due_date)) return (a.due_date ? 0 : 1) - (b.due_date ? 0 : 1);
      return sign * cmp(a, b);
    });
  }, [items, sort, statusOf, memberMap]);

  function toggle(key: SortKey) {
    setSort((cur) => (cur?.key === key ? (cur.dir === "asc" ? { key, dir: "desc" } : null) : { key, dir: "asc" }));
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="max-w-xl">
        <QuickAdd
          label="Tambah task"
          members={members}
          disabled={quickAddDisabled}
          inputRef={input}
          onSubmit={(text) => onQuickAdd(text, target?.id ?? null)}
        />
        {target && <p className="mt-1 text-xs text-muted">Masuk ke {target.name}. Token: !bug !fitur @nama #tinggi req:email</p>}
      </div>

      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-control bg-danger-bg py-1 pl-3 pr-1 text-sm font-semibold text-danger">
          <span className="min-w-0 flex-1 py-2">{error}</span>
          <button
            type="button"
            aria-label="Tutup pesan"
            onClick={clearError}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control hover:bg-danger/10 md:size-9"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      )}

      {items.size === 0 ? (
        <p className="rounded-card border border-dashed border-border-strong bg-surface px-4 py-3 text-base">{EMPTY_PROJECT_TEXT}</p>
      ) : (
        <div className="relative overflow-x-auto rounded-card border border-border bg-surface">
          <table className="w-full min-w-[44rem] border-collapse text-left text-base">
            <caption className="sr-only">Daftar task</caption>
            <thead>
              <tr className="border-b border-border">
                {COLUMNS.map((c) => {
                  const dir = sort?.key === c.key ? sort.dir : null;
                  return (
                    <th
                      key={c.key}
                      scope="col"
                      aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined}
                      className="px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted"
                    >
                      <button
                        type="button"
                        onClick={() => toggle(c.key)}
                        className="inline-flex min-h-11 items-center gap-1 rounded-control uppercase hover:text-text md:min-h-9"
                      >
                        {c.label}
                        {dir === "asc" && <ArrowUp aria-hidden className="size-3" />}
                        {dir === "desc" && <ArrowDown aria-hidden className="size-3" />}
                      </button>
                    </th>
                  );
                })}
                <th scope="col" className="px-3 py-1">
                  <span className="sr-only">Aksi</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((it) => {
                const temp = isTempItem(it);
                const st = statusOf.get(it.status_id)?.s;
                return (
                  <tr key={it.id} data-item-id={it.id} aria-busy={temp || undefined} className={cn("border-b border-border last:border-0", temp && "opacity-70")}>
                    <td className="whitespace-nowrap px-3 py-2 text-xs font-semibold text-muted">{it.key}</td>
                    <td className="px-3 py-2">
                      <span className="flex flex-wrap items-center gap-2">
                        {it.type !== "task" && <Chip tone={it.type === "bug" ? "bug" : "feature"}>{TYPE_LABEL[it.type]}</Chip>}
                        {temp ? (
                          <span className="font-semibold">{it.title}</span>
                        ) : (
                          <Link href={hrefFor(it)} scroll={false} className="inline-flex min-h-11 items-center font-semibold hover:underline md:min-h-9">
                            {it.title}
                          </Link>
                        )}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{st?.name ?? ""}</td>
                    <td className="whitespace-nowrap px-3 py-2">{it.priority === "none" ? <span className="text-muted">–</span> : PRIORITY_LABEL[it.priority]}</td>
                    <td className="px-3 py-2">
                      <AssigneeAvatars ids={it.assignee_ids} members={memberMap} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{formatDueDate(it.due_date) || <span className="text-muted">–</span>}</td>
                    <td className="px-1 py-1">
                      {!temp && (
                        <MoveMenu
                          item={it}
                          statuses={ordered}
                          disabled={resyncing || pending.has(it.id)}
                          onSelect={(to) => void move(it.id, to.id, null)}
                        />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
