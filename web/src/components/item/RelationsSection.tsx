"use client";

import { Plus, X } from "lucide-react";
import Link from "next/link";
import { useId, useMemo, useState } from "react";
import { categoryEmoji } from "@/lib/board";
import { useItemsById } from "@/lib/lookup";
import {
  ADD_KINDS,
  addRelation,
  entryNote,
  GROUP_LABEL,
  GROUP_OF_KIND,
  groupRelations,
  RELATION_GROUPS,
  relationRowText,
  removeRelation,
  type RelationEntry,
  type RelationGroup,
  type RequestKind,
} from "@/lib/relations";
import type { ProjectRef } from "@/lib/search";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Relation, Status } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { Popover } from "@/components/ui/Popover";
import { EMPTY_ROW_CLASS, PanelSection } from "./PanelSection";
import { TaskPicker } from "./TaskPicker";

// Phones: the title takes the first line, status · key · note the second (like the sub-task rows).
const titleClass = "min-w-0 break-words text-sm font-semibold max-md:order-first max-md:basis-full md:flex-1";

export interface RelationsSectionProps {
  item: Item;
  project: ProjectRef;
  /** The project's board items (the store). */
  items: Map<string, Item>;
  relations: Map<string, Relation>;
  statuses: Status[];
  sync: ProjectSync;
  open: boolean;
  onToggle: () => void;
  /** Adding and removing are offered (lib/readOnly relationsWritable). */
  writable: boolean;
  /** A resync is running: no writes for now. */
  disabled: boolean;
  hrefFor?: (it: Item) => string;
  onOpen?: (it: Item) => void;
}

/**
 * "Relasi · 3" (spec §5.2): only the groups that have rows, from Memblokir ·
 * Diblokir oleh · Duplikat dari · Punya duplikat · Terkait. A row is key,
 * title, status and × ("Hapus relasi"). An end off the board (archived, a
 * declined intake duplicate) comes from the lookup cache, never the store.
 */
export function RelationsSection({ item, project, items, relations, statuses, sync, open, onToggle, writable, disabled, hrefFor, onOpen }: RelationsSectionProps) {
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());

  // Ends that are not on the board, resolved by id through the lookup cache.
  const missing = useMemo(() => {
    const out: string[] = [];
    for (const list of Object.values(groupRelations(item.id, relations.values(), items))) {
      for (const e of list ?? []) if (!e.other && !out.includes(e.otherId)) out.push(e.otherId);
    }
    return out.sort();
  }, [item.id, relations, items]);
  const resolved = useItemsById(missing, project);
  const groups = useMemo(
    () => groupRelations(item.id, relations.values(), resolved.size === 0 ? items : { get: (id: string) => items.get(id) ?? resolved.get(id) }),
    [item.id, relations, items, resolved],
  );
  // The add popover's state lives here: the first relation turns the one-row section into the full one, which
  // mounts the trigger elsewhere; the open popover, its request and its error must survive that.
  const addState = useAddState();
  const count = RELATION_GROUPS.reduce((n, g) => n + (groups[g]?.length ?? 0), 0);

  const remove = async (r: Relation) => {
    setError(null);
    setRemoving((s) => new Set(s).add(r.id));
    const res = await removeRelation(sync, r.id);
    setRemoving((s) => {
      const next = new Set(s);
      next.delete(r.id);
      return next;
    });
    if (!res.ok) setError(res.message);
  };

  const add = (
    <AddRelation
      state={addState}
      item={item}
      project={project}
      items={items}
      groups={groups}
      sync={sync}
      disabled={disabled}
      empty={count === 0}
      onAdded={() => setError(null)}
    />
  );

  if (count === 0) {
    if (!writable) return null;
    return <PanelSection title="Relasi" open={false} onToggle={onToggle} emptyContent={add} />;
  }

  return (
    <PanelSection title="Relasi" count={count} open={open} onToggle={onToggle}>
      {RELATION_GROUPS.map((g) => {
        const list = groups[g];
        if (!list) return null;
        return (
          <RelationGroupList
            key={g}
            group={g}
            entries={list}
            statuses={statuses}
            writable={writable}
            disabled={disabled}
            removing={removing}
            onRemove={(r) => void remove(r)}
            hrefFor={hrefFor}
            onOpen={onOpen}
          />
        );
      })}
      {error && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
      {writable && <div>{add}</div>}
    </PanelSection>
  );
}

function RelationGroupList({
  group,
  entries,
  statuses,
  writable,
  disabled,
  removing,
  onRemove,
  hrefFor,
  onOpen,
}: {
  group: RelationGroup;
  entries: RelationEntry[];
  statuses: Status[];
  writable: boolean;
  disabled: boolean;
  removing: ReadonlySet<string>;
  onRemove: (r: Relation) => void;
  hrefFor?: (it: Item) => string;
  onOpen?: (it: Item) => void;
}) {
  const id = useId();
  return (
    <div data-relation-group={group} className="flex flex-col gap-1">
      <h4 id={`${id}-h`} className="text-xs font-semibold text-muted">
        {GROUP_LABEL[group]}
      </h4>
      <ul aria-labelledby={`${id}-h`} className="flex flex-col divide-y divide-border rounded-control border border-border">
        {entries.map((e, i) => {
          const other = e.other;
          const st = other ? statuses.find((s) => s.id === other.status_id) : undefined;
          const note = entryNote(e);
          const temp = e.relation.id.startsWith("tmp-");
          const textId = `${id}-r${i}`;
          return (
            <li
              key={e.relation.id}
              data-relation-row={e.otherId}
              aria-busy={temp || undefined}
              className={cn("flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 py-2 pl-3 pr-1 md:min-h-10 md:flex-nowrap md:py-1", temp && "opacity-70")}
            >
              <span id={textId} className="sr-only">
                {relationRowText(group, e)}
              </span>
              {/* Desktop: a fixed status column; phones: no empty gap before the key. A declined request has no
                  board status: its column says where it went. */}
              <span className={cn("shrink-0 md:w-28", !st && !e.declinedIntake && "max-md:hidden")}>
                {e.declinedIntake ? (
                  <Chip className="text-muted">Ditolak di Intake</Chip>
                ) : (
                  st && (
                    <Chip>
                      <span aria-hidden>{categoryEmoji(st.category)}</span>
                      {st.name}
                    </Chip>
                  )
                )}
              </span>
              <span className="shrink-0 text-xs font-semibold text-muted tabular-nums">{other?.key ?? ""}</span>
              {other ? (
                <Link
                  href={hrefFor ? hrefFor(other) : `?item=${encodeURIComponent(other.key)}`}
                  scroll={false}
                  onNavigate={
                    onOpen &&
                    ((ev) => {
                      ev.preventDefault();
                      onOpen(other);
                    })
                  }
                  className={cn(titleClass, "text-text hover:underline", (e.archived || e.declinedIntake) && "text-muted")}
                >
                  {other.title}
                </Link>
              ) : (
                <span className={cn(titleClass, "text-muted")}>…</span>
              )}
              {note && !e.declinedIntake && <span className="shrink-0 text-xs text-muted">({note})</span>}
              {writable && (
                <button
                  type="button"
                  aria-label="Hapus relasi"
                  aria-describedby={textId}
                  disabled={disabled || temp || removing.has(e.relation.id)}
                  onClick={() => onRemove(e.relation)}
                  className="ml-auto inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-danger disabled:cursor-not-allowed disabled:opacity-50 md:size-8"
                >
                  <X aria-hidden className="size-4" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The add popover's state, kept by the section (see RelationsSection). */
type AddState = ReturnType<typeof useAddState>;

function useAddState() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<RequestKind>("relates_to");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  return { open, setOpen, kind, setKind, busy, setBusy, error, setError, text, setText };
}

/**
 * "+ Tambah relasi": a popover (a sheet on phones) with the kind, then the
 * task picker (board and archive, F5). Picking adds the relation; the api's
 * refusal (cycle, duplicate both ways, exists, …) stays in the popover.
 */
function AddRelation({
  state,
  item,
  project,
  items,
  groups,
  sync,
  disabled,
  empty,
  onAdded,
}: {
  state: AddState;
  item: Item;
  project: ProjectRef;
  items: Map<string, Item>;
  groups: ReturnType<typeof groupRelations>;
  sync: ProjectSync;
  disabled: boolean;
  empty: boolean;
  onAdded: () => void;
}) {
  const phone = useMediaQuery("(max-width: 767px)");
  const { open, setOpen, kind, setKind, busy, setBusy, error, setError, text, setText } = state;
  const kindName = useId();

  const exclude = useMemo(() => [item.id, ...(groups[GROUP_OF_KIND[kind]] ?? []).map((e) => e.otherId)], [item.id, groups, kind]);
  const boardItems = useMemo(() => [...items.values()], [items]);

  const setShown = (o: boolean) => {
    if (busy && !o) return;
    setOpen(o);
    if (!o) {
      setError(null);
      setText("");
    }
  };
  const pick = async (other: Item) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await addRelation(sync, { projectId: project.id, itemId: item.id, otherId: other.id, kind });
    setBusy(false);
    if (res.ok) {
      onAdded();
      setOpen(false);
      setText("");
    } else setError(res.message);
  };

  const body = (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-sm font-semibold text-text">Jenis relasi</legend>
        <div className="flex flex-wrap gap-2 max-md:grid max-md:grid-cols-2">
          {ADD_KINDS.map((k) => (
            <label
              key={k.kind}
              className={cn(
                "relative inline-flex min-h-11 cursor-pointer items-center justify-center rounded-chip border px-3 text-sm font-semibold transition-colors duration-150 ease-out md:min-h-8",
                "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent",
                kind === k.kind ? "border-accent bg-accent/15 text-accent-text" : "border-border text-muted hover:bg-bg hover:text-text",
              )}
            >
              <input
                type="radio"
                name={kindName}
                value={k.kind}
                checked={kind === k.kind}
                onChange={() => {
                  setKind(k.kind);
                  setError(null);
                }}
                className="sr-only"
              />
              {k.label}
            </label>
          ))}
        </div>
      </fieldset>
      <TaskPicker
        projectId={project.id}
        projectKey={project.key}
        items={boardItems}
        exclude={exclude}
        onPick={(it) => void pick(it)}
        label="Cari task"
        includeArchived
        busy={busy}
        text={text}
        onTextChange={setText}
        autoFocus={!phone}
      />
      {error && (
        <p role="alert" className="text-sm font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );

  const trigger = (
    <button
      type="button"
      disabled={disabled}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={phone ? () => setShown(true) : undefined}
      className={
        empty
          ? EMPTY_ROW_CLASS
          : "-mx-2 inline-flex min-h-11 items-center gap-2 rounded-control px-2 text-sm font-semibold text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text disabled:cursor-not-allowed disabled:opacity-60 md:min-h-9"
      }
    >
      <Plus aria-hidden className="size-4" />
      Tambah relasi
    </button>
  );

  if (phone) {
    return (
      <>
        {trigger}
        <Dialog open={open} onOpenChange={setShown} title="Tambah relasi" description={`Untuk ${item.key}.`} variant="sheet" className="gap-4 p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))]">
          {body}
        </Dialog>
      </>
    );
  }
  return (
    <Popover
      trigger={trigger}
      title="Tambah relasi"
      open={open}
      onOpenChange={setShown}
      anchorClassName={empty ? "flex" : "inline-flex"}
      className="flex w-[28rem] max-w-[calc(100vw-2rem)] flex-col"
    >
      {body}
    </Popover>
  );
}
