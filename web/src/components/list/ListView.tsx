"use client";

import { ArrowDown, ArrowUp, ArrowUpDown, X } from "lucide-react";
import Link from "next/link";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { compareInstant } from "@/lib/instant";
import { compareItems, formatDueDate, PRIORITY_LABEL, PRIORITY_RANK, sortedStatuses, TYPE_LABEL } from "@/lib/board";
import type { CardMeta } from "@/lib/subtasks";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Module, Project, Status } from "@/lib/types";
import { useModuleColumn } from "@/lib/modules";
import { ModuleChips, ModuleColumnToggle } from "@/components/modules/ModuleChips";
import { AssigneeAvatars } from "@/components/board/Card";
import { QuickAdd, useNewTaskHotkey } from "@/components/board/QuickAdd";
import { AttachmentsChip, BlockedChip, DueChip, ParentLine, PointsChip, SubtasksChip } from "@/components/board/MetaChips";
import { MoveMenu } from "@/components/board/MoveMenu";
import { PriorityChip } from "@/components/board/PriorityChip";
import { isTempItem, type CreateExtra } from "@/components/board/useCreateItem";
import { defaultInterceptor, useMoveItem, type DropInterceptor } from "@/components/board/useMoveItem";
import { EmptyProject } from "@/components/board/EmptyProject";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { sortFromSearch, VIEW_SORT_KEYS, withSort, type ViewSortKey } from "@/lib/views";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";

/** The sorts the List can show: exactly the sort keys a saved view may store (one list, in lib/views.ts). */
export const LIST_SORT_KEYS = VIEW_SORT_KEYS;
export type ListSortKey = ViewSortKey;
type SortKey = ListSortKey;

/** Rows rendered at first and per "Tampilkan lebih banyak": a long-lived project has thousands. */
export const LIST_PAGE = 100;
type Dir = "asc" | "desc";

/** The List's sort; null is the board's own order. Owned by the page so the desktop toolbar can show it. */
export type ListSort = { key: ListSortKey; dir: Dir } | null;

/**
 * A sort, or a change computed from the latest sort. On the project page the
 * latest is the one last written to the URL (useSearchParams answers a write in
 * a transition, so the rendered `sort` can lag one click behind); a cycle or
 * module page keeps it in useState, whose setter takes the same shape.
 */
export type ListSortUpdate = ListSort | ((latest: ListSort) => ListSort);

/** The List's sort that `params` holds (sort=due / sort=-due), or null (the board's order). */
export function listSortFromSearch(params: URLSearchParams): ListSort {
  const s = sortFromSearch(params);
  return s && (LIST_SORT_KEYS as readonly string[]).includes(s.key) ? (s as ListSort) : null;
}

/** The search params after `update`, composed on the sort `current` holds; other params stay. */
export function nextSortSearch(current: URLSearchParams, update: ListSortUpdate): URLSearchParams {
  return withSort(current, typeof update === "function" ? update(listSortFromSearch(current)) : update);
}

const flipped = (latest: ListSort): ListSort => latest && { key: latest.key, dir: latest.dir === "asc" ? "desc" : "asc" };

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "key", label: "Kode" },
  { key: "title", label: "Judul" },
  { key: "status", label: "Status" },
  { key: "priority", label: "Prioritas" },
  { key: "assignees", label: "Penerima tugas" },
  { key: "due", label: "Tenggat" },
];

/** Sorts without a column of their own in the table: only in the select. */
const EXTRA_SORTS = [
  { key: "start", label: "Tanggal mulai" },
  { key: "estimate", label: "Estimasi" },
  { key: "created_at", label: "Dibuat" },
  { key: "updated_at", label: "Diperbarui" },
] as const;

/** The sort select: the table's headers minus the ones that are not worth sorting by, then the extra sorts. */
const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: "key", label: "Kode" },
  { key: "title", label: "Judul" },
  { key: "status", label: "Status" },
  { key: "priority", label: "Prioritas" },
  { key: "due", label: "Tenggat" },
  ...EXTRA_SORTS,
];
/** The desktop toolbar's select: every column (the table sorts by assignee too), then the extra sorts. */
const ALL_SORT_OPTIONS: { key: SortKey; label: string }[] = [...COLUMNS, ...EXTRA_SORTS];

export interface ListViewProps {
  project: Project;
  sync: ProjectSync;
  statuses: Status[];
  items: Map<string, Item>;
  members: Member[];
  hrefFor: (item: Item) => string;
  /** Opens a row on a plain click instead of following `href` (see Card's onOpen). */
  onOpen?: (item: Item) => void;
  /** `extra`: the `cycle` / `module` prop's id, sent by the quick add on that page. */
  onQuickAdd: (text: string, statusId: string | null, extra?: CreateExtra) => Promise<string | null>;
  quickAddDisabled: boolean;
  /** An archived project: no quick add, no first-task button, no moves. */
  readOnly?: boolean;
  /** A reload is in flight: nothing can be moved. */
  resyncing?: boolean;
  dropInterceptor?: DropInterceptor;
  sort: ListSort;
  onSortChange: (update: ListSortUpdate) => void;
  /** `items` is a filtered subset of a project that has tasks: an empty result is "no match", not "no task yet". */
  filtered?: boolean;
  /** Shown instead of the rows when a filter leaves nothing. */
  noMatches?: ReactNode;
  /** Shown under the quick add (a task just created that the filter hides). */
  createdNotice?: ReactNode;
  /** Per-row meta over the whole project (lib/subtasks useCardMeta). */
  meta?: ReadonlyMap<string, CardMeta>;
  // --- T32: a cycle's task list (spec §5.7): the quick add fills cycle_id; an ended cycle takes no new task (F31).
  cycle?: { id: string; name: string; open: boolean };
  // --- end T32
  // --- T33: a module's task list (spec §5.8): the quick add fills module_ids. `modules` (fase2): the optional "Modul" column.
  module?: { id: string; name: string };
  modules?: ReadonlyMap<string, Module>;
  // --- end T33
}

/** "Urutkan" select plus the direction toggle: on the phone above the cards, on desktop in the filter toolbar. */
export function ListSortControl({ sort, onSortChange, compact = false }: { sort: ListSort; onSortChange: (update: ListSortUpdate) => void; compact?: boolean }) {
  const id = useId();
  // The desktop table can also sort by assignee (its header), so the toolbar select offers every column.
  const options = compact || sort?.key === "assignees" ? ALL_SORT_OPTIONS : SORT_OPTIONS;
  return (
    <div className="flex items-center gap-2">
      {/* In the toolbar below 1280 px the word is for screen readers only: the select shares a line with the count and the switcher. */}
      <label htmlFor={id} className={cn("text-sm font-semibold text-muted", compact && "max-xl:sr-only")}>
        Urutkan
      </label>
      <span className="relative inline-flex">
        {/* Without the visible word "Urutkan" (below 1280 px) the icon says what the select is. */}
        {compact && <ArrowUpDown aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted xl:hidden" />}
        <select
          id={id}
          value={sort?.key ?? ""}
          onChange={(e) => onSortChange(e.target.value ? { key: e.target.value as SortKey, dir: "asc" } : null)}
          className={cn("rounded-control border border-border bg-surface px-3", compact ? "min-h-9 text-sm max-xl:pl-8 max-xl:pr-2" : "min-h-11 text-base")}
        >
          <option value="">Urutan papan</option>
          {options.map((o) => (
            <option key={o.key} value={o.key}>
              {o.label}
            </option>
          ))}
        </select>
      </span>
      {sort && (
        <button
          type="button"
          // Built on the latest sort: a click right after choosing a key flips that key, not the rendered one.
          onClick={() => onSortChange(flipped)}
          aria-label={sort.dir === "asc" ? "Urutan naik, ketuk untuk membalik" : "Urutan turun, ketuk untuk membalik"}
          className={cn("inline-flex items-center justify-center rounded-control border border-border bg-surface", compact ? "size-9" : "size-11")}
        >
          {sort.dir === "asc" ? <ArrowUp aria-hidden className="size-4" /> : <ArrowDown aria-hidden className="size-4" />}
        </button>
      )}
    </div>
  );
}

/**
 * `list` (in the board's order) sorted by `sort`, in place. Tasks without the
 * value (no due or start date, no estimate) go last in either direction;
 * ties keep the board's order.
 */
export function sortListRows(list: Item[], sort: NonNullable<ListSort>, statusIndex: (it: Item) => number, firstName: (it: Item) => string): Item[] {
  // Sorts on a value a task may lack (no due or start date, no estimate): those tasks go last in either direction.
  const optional = (it: Item): unknown =>
    sort.key === "due" ? it.due_date : sort.key === "start" ? it.start_date : sort.key === "estimate" ? it.estimate_points : 0;
  const text = (x: string | null | undefined, y: string | null | undefined) => ((x ?? "") < (y ?? "") ? -1 : (x ?? "") > (y ?? "") ? 1 : 0);
  const cmp = (a: Item, b: Item): number => {
    switch (sort.key) {
      case "key":
        return a.number - b.number;
      case "title":
        return a.title.localeCompare(b.title, "id");
      case "status":
        return statusIndex(a) - statusIndex(b);
      case "priority":
        return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      case "assignees":
        return firstName(a).localeCompare(firstName(b), "id");
      case "due":
        return text(a.due_date, b.due_date);
      case "start":
        return text(a.start_date, b.start_date);
      case "estimate":
        return (a.estimate_points ?? 0) - (b.estimate_points ?? 0);
      // The api's timestamps carry their zone: ordered by the instant, not the text.
      case "created_at":
        return compareInstant(a.created_at, b.created_at);
      case "updated_at":
        return compareInstant(a.updated_at, b.updated_at);
    }
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return list.sort((a, b) => {
    const x = optional(a);
    const y = optional(b);
    const lackX = x === null || x === undefined || x === "";
    const lackY = y === null || y === undefined || y === "";
    if (lackX || lackY) return (lackX ? 1 : 0) - (lackY ? 1 : 0);
    return sign * cmp(a, b);
  });
}

export function ListView({
  project,
  sync,
  statuses,
  items,
  members,
  hrefFor,
  onOpen,
  onQuickAdd,
  quickAddDisabled,
  readOnly = false,
  resyncing = false,
  dropInterceptor = defaultInterceptor,
  sort,
  onSortChange,
  filtered = false,
  noMatches,
  createdNotice,
  meta,
  cycle,
  module,
  modules,
}: ListViewProps) {
  const { move, pending, error, clearError } = useMoveItem(project, sync, dropInterceptor);
  const narrow = useMediaQuery("(max-width: 767px)");
  const [limit, setLimit] = useState(LIST_PAGE);
  const ordered = useMemo(() => sortedStatuses(statuses), [statuses]);
  const statusOf = useMemo(() => new Map(ordered.map((s, i) => [s.id, { s, i }])), [ordered]);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const target = ordered.find((s) => s.category === "unstarted") ?? null;
  const input = useRef<HTMLInputElement | null>(null);
  useNewTaskHotkey(() => input.current);
  // --- T33: the "Modul" column, a per-device choice offered once the project has a module.
  const [moduleCol, setModuleCol] = useModuleColumn();
  // Not on a module's own page: every row there has that module.
  const moduleToggle = modules && modules.size > 0 && items.size > 0 && !module ? <ModuleColumnToggle on={moduleCol} onChange={setModuleCol} /> : null;
  const showModules = !!moduleToggle && moduleCol;
  // --- end T33

  const rows = useMemo(() => {
    const list = [...items.values()];
    // Default: the board's own order, column by column.
    list.sort((a, b) => (statusOf.get(a.status_id)?.i ?? 0) - (statusOf.get(b.status_id)?.i ?? 0) || compareItems(a, b));
    if (!sort) return list;
    return sortListRows(list, sort, (it) => statusOf.get(it.status_id)?.i ?? 0, (it) => memberMap.get(it.assignee_ids[0])?.name ?? "");
  }, [items, sort, statusOf, memberMap]);

  const opener = (it: Item) =>
    onOpen &&
    ((e: { preventDefault: () => void }) => {
      e.preventDefault();
      onOpen(it);
    });

  const shown = rows.length > limit ? rows.slice(0, limit) : rows;
  const more =
    rows.length > limit ? (
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => setLimit((n) => n + LIST_PAGE)}
          className="min-h-11 rounded-control border border-border bg-surface px-4 text-sm font-semibold hover:bg-bg md:min-h-9"
        >
          Tampilkan lebih banyak
        </button>
        <span className="text-sm text-muted">
          {limit} dari {rows.length} task ditampilkan
        </span>
      </div>
    ) : null;

  function toggle(key: SortKey) {
    onSortChange((latest) => (latest?.key === key ? (latest.dir === "asc" ? { key, dir: "desc" } : null) : { key, dir: "asc" }));
  }

  return (
    <div className="flex flex-col gap-3">
      {/* T33: the quick add shares its row with the desktop "Kolom Modul" toggle. */}
      {((!readOnly && (!cycle || cycle.open)) || (moduleToggle && !narrow)) && (
        <div className="flex items-start justify-between gap-3">
          {!readOnly && (!cycle || cycle.open) ? (
            <div className="min-w-0 max-w-xl flex-1" data-quick-add-host="">
              <QuickAdd
                label="Tambah task"
                members={members}
                disabled={quickAddDisabled}
                inputRef={input}
                onSubmit={(text) => onQuickAdd(text, target?.id ?? null, { cycle_id: cycle?.id, module_id: module?.id })}
              />
              {target && (
                <p className="mt-1 text-xs text-muted">
                  Masuk ke {target.name}
                  {cycle && ` · ${cycle.name}`}
                  {module && ` · ${module.name}`}. Token: !bug !fitur @nama #tinggi req:email
                </p>
              )}
              {createdNotice && <div className="mt-2">{createdNotice}</div>}
            </div>
          ) : (
            <span />
          )}
          {!narrow && moduleToggle}
        </div>
      )}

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
        filtered ? noMatches : <EmptyProject onAdd={() => input.current?.focus()} readOnly={readOnly} />
      ) : narrow ? (
        <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ListSortControl sort={sort} onSortChange={onSortChange} />
          {moduleToggle}
        </div>
        <ul aria-label="Daftar task" className="flex flex-col gap-2">
          {shown.map((it) => {
            const temp = isTempItem(it);
            const st = statusOf.get(it.status_id)?.s;
            const m = meta?.get(it.id);
            return (
              <li
                key={it.id}
                data-item-id={it.id}
                aria-busy={temp || undefined}
                className={cn("relative flex flex-col gap-2 rounded-card border border-border bg-surface p-3 shadow-card", temp && "opacity-70")}
              >
                {/* Only this top row makes room for the move menu (absolute, 44 px); title and meta use the full width. */}
                <span className="flex min-h-9 flex-wrap items-center gap-1 pr-11">
                  <Chip data-meta="type" tone={it.type === "bug" ? "bug" : it.type === "feature" ? "feature" : "neutral"}>
                    {TYPE_LABEL[it.type]}
                  </Chip>
                  <PriorityChip priority={it.priority} all />
                  {st && <Chip tone="accent">{st.name}</Chip>}
                  {m?.blocked && <BlockedChip />}
                </span>
                {temp ? (
                  <span className="break-words text-base font-semibold">{it.title}</span>
                ) : (
                  <Link href={hrefFor(it)} scroll={false} onNavigate={opener(it)} className="break-words text-base font-semibold hover:underline">
                    {it.title}
                  </Link>
                )}
                {m?.parentKey && <ParentLine parentKey={m.parentKey} />}
                {showModules && !!it.module_ids?.length && <ModuleChips ids={it.module_ids} modules={modules!} />}
                <span className="flex flex-wrap items-center gap-1 text-xs text-muted">
                  <span className="mr-1 whitespace-nowrap font-semibold">{it.key}</span>
                  <PointsChip points={it.estimate_points} />
                  <SubtasksChip progress={m?.progress} />
                  <AttachmentsChip count={it.attachment_count} />
                  <DueChip due={it.due_date} />
                  <span className="ml-auto">
                    <AssigneeAvatars ids={it.assignee_ids} members={memberMap} />
                  </span>
                </span>
                {!temp && (
                  <MoveMenu
                    item={it}
                    statuses={ordered}
                    disabled={readOnly || resyncing || pending.has(it.id)}
                    onSelect={(to) => void move(it.id, to.id, null)}
                    className="absolute right-1 top-1"
                  />
                )}
              </li>
            );
          })}
        </ul>
        {more}
        </>
      ) : (
        <div className="relative overflow-x-auto rounded-card border border-border bg-surface">
          <table className={cn("w-full border-collapse text-left text-base", showModules ? "min-w-[52rem]" : "min-w-[44rem]")}>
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
                {showModules && (
                  <th scope="col" className="w-40 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted">
                    Modul
                  </th>
                )}
                <th scope="col" className="px-3 py-1">
                  <span className="sr-only">Aksi</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((it) => {
                const temp = isTempItem(it);
                const st = statusOf.get(it.status_id)?.s;
                const m = meta?.get(it.id);
                const chips = m?.blocked || it.estimate_points != null || m?.progress?.label || !!it.attachment_count;
                return (
                  <tr key={it.id} data-item-id={it.id} aria-busy={temp || undefined} className={cn("border-b border-border last:border-0", temp && "opacity-70")}>
                    <td className="whitespace-nowrap px-3 py-2 text-xs font-semibold text-muted">{it.key}</td>
                    <td className="px-3 py-2">
                      <span className="flex flex-wrap items-center gap-2">
                        {it.type !== "task" && (
                          <Chip data-meta="type" tone={it.type === "bug" ? "bug" : "feature"}>
                            {TYPE_LABEL[it.type]}
                          </Chip>
                        )}
                        {temp ? (
                          <span className="font-semibold">{it.title}</span>
                        ) : (
                          <Link href={hrefFor(it)} scroll={false} onNavigate={opener(it)} className="inline-flex min-h-11 items-center font-semibold hover:underline md:min-h-9">
                            {it.title}
                          </Link>
                        )}
                        {chips && (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            {m?.blocked && <BlockedChip />}
                            <PointsChip points={it.estimate_points} />
                            <SubtasksChip progress={m?.progress} />
                            <AttachmentsChip count={it.attachment_count} />
                          </span>
                        )}
                      </span>
                      {m?.parentKey && <ParentLine parentKey={m.parentKey} />}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{st?.name ?? ""}</td>
                    <td className="whitespace-nowrap px-3 py-2">{it.priority === "none" ? <span className="text-muted">–</span> : PRIORITY_LABEL[it.priority]}</td>
                    <td className="px-3 py-2">
                      <AssigneeAvatars ids={it.assignee_ids} members={memberMap} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">{formatDueDate(it.due_date) || <span className="text-muted">–</span>}</td>
                    {showModules && (
                      <td className="px-3 py-2">
                        <ModuleChips ids={it.module_ids} modules={modules!} max={1} />
                      </td>
                    )}
                    <td className="px-1 py-1">
                      {!temp && (
                        <MoveMenu
                          item={it}
                          statuses={ordered}
                          disabled={readOnly || resyncing || pending.has(it.id)}
                          onSelect={(to) => void move(it.id, to.id, null)}
                        />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {more && <div className="border-t border-border p-2">{more}</div>}
        </div>
      )}
    </div>
  );
}
