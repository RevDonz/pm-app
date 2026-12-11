"use client";

import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type ScreenReaderInstructions,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronRight, GripVertical, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, newMutationId } from "@/lib/api";
import { sortedStatuses } from "@/lib/board";
import { colorName, DEFAULT_LABEL_COLOR } from "@/lib/labelPalette";
import {
  CATEGORY_HELP,
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  createStatus,
  DEFAULT_NEW_CATEGORY,
  deleteStatus,
  fetchStatusUsage,
  MAX_STATUS_NAME,
  MAX_STATUSES,
  moveIds,
  patchStatus,
  reorderStatuses,
  statusUsageKey,
  withOrder,
  type NewStatus,
  type StatusUsage,
} from "@/lib/statuses";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Status, StatusCategory } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { ColorPicker } from "@/components/ui/ColorPicker";
import { cn } from "@/components/ui/cn";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { DeleteStatusDialog } from "./DeleteStatusDialog";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Terjadi kesalahan. Coba lagi.");

/** The store's optimistic layer (status.updated echoes confirm the patches). */
export type StatusSync = Pick<ProjectSync, "applyOptimistic" | "confirm" | "rollback">;

/** admin: everything; member: read only; archived: read only for everyone (content writes answer 409 project_archived). */
export type StatusSettingsMode = "admin" | "member" | "archived";

export interface StatusSettingsProps {
  projectId: string;
  /** The live list (the store; status.updated replaces it). */
  statuses: Status[];
  /** The store has its first snapshot. */
  ready: boolean;
  sync: StatusSync;
  mode: StatusSettingsMode;
  /** A reload is in flight: the list is not live, so nothing can be changed. */
  resyncing?: boolean;
  /** Changes whenever tasks move (the store's item maps): the task counts are refreshed shortly after. */
  itemsVersion?: unknown;
}

const NOTE: Record<Exclude<StatusSettingsMode, "admin">, string> = {
  member: "Hanya admin yang bisa mengubah status.",
  archived: "Proyek ini diarsipkan. Pulihkan proyek untuk mengubah status.",
};

const NOT_EMPTY_HELP = "Kosongkan status ini dulu untuk mengganti kategorinya.";
const USAGE_REFRESH_MS = 800;

const selectClass = "min-h-11 rounded-control border border-border-strong bg-surface px-3 text-base disabled:cursor-not-allowed disabled:border-border disabled:bg-bg disabled:text-muted md:min-h-9";
const iconButton =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text disabled:cursor-not-allowed disabled:opacity-40 md:size-9";

const SCREEN_READER_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable: "Untuk mengurutkan status, tekan spasi. Lalu pakai panah atas dan bawah, spasi untuk menjatuhkan, atau Escape untuk membatalkan.",
};

/**
 * Pengaturan proyek › Status (spec §5.1). The order here is the board's column
 * order: a drag handle (dnd-kit; keyboard: Space, arrows, Space) or, on
 * phones, ↑/↓ buttons save it at once. Name, colour and category save per row;
 * errors stay in their row. Every change goes through the store's optimistic
 * layer and is confirmed by the status.updated echo, so other tabs and members
 * see it live. Task counts come from /statuses/usage.
 */
export function StatusSettings({ projectId, statuses, ready, sync, mode, resyncing = false, itemsVersion }: StatusSettingsProps) {
  const qc = useQueryClient();
  const usage = useQuery({ queryKey: statusUsageKey(projectId), queryFn: () => fetchStatusUsage(projectId) });
  const list = useMemo(() => sortedStatuses(statuses), [statuses]);
  const [errors, setErrors] = useState<Map<string, string>>(new Map());
  const [deleting, setDeleting] = useState<string | null>(null);
  const [announce, setAnnounce] = useState("");
  const focusAfter = useRef<{ id: string; dir: "up" | "down" } | null>(null);
  /** After a delete: the index the deleted row had, so the focus lands on the row that takes its place. */
  const focusAfterDelete = useRef<{ id: string; index: number } | null>(null);
  const editable = mode === "admin";
  const headingId = useId();

  // Task counts follow the board: refresh a moment after tasks or statuses change.
  const refreshKey = useRef({ itemsVersion, statuses });
  useEffect(() => {
    const prev = refreshKey.current;
    refreshKey.current = { itemsVersion, statuses };
    if (prev.itemsVersion === itemsVersion && prev.statuses === statuses) return;
    const t = setTimeout(() => void qc.invalidateQueries({ queryKey: statusUsageKey(projectId) }), USAGE_REFRESH_MS);
    return () => clearTimeout(t);
  }, [itemsVersion, statuses, qc, projectId]);

  // ↑/↓ keeps the focus on the arrow that was pressed (or the other one at an end) after the row moved.
  useLayoutEffect(() => {
    const f = focusAfter.current;
    if (!f) return;
    focusAfter.current = null;
    const row = document.querySelector(`[data-status-row="${cssEscape(f.id)}"]`);
    const want = row?.querySelector<HTMLButtonElement>(`[data-reorder="${f.dir}"]`);
    const other = row?.querySelector<HTMLButtonElement>(`[data-reorder="${f.dir === "up" ? "down" : "up"}"]`);
    (want && !want.disabled ? want : other)?.focus();
  }, [list]);

  // A deleted row leaves with the status.updated echo, before or after the dialog closes: the focus then goes
  // to the ⋯ of the row now in its place (or the last one).
  const listRef = useRef(list);
  const focusReplacement = useCallback(() => {
    const d = focusAfterDelete.current;
    if (!d || listRef.current.some((s) => s.id === d.id)) return false;
    focusAfterDelete.current = null;
    const menus = document.querySelectorAll<HTMLButtonElement>("[data-status-menu]");
    menus[Math.min(d.index, menus.length - 1)]?.focus();
    return true;
  }, []);
  useLayoutEffect(() => {
    listRef.current = list;
    if (!deleting) focusReplacement(); // while the dialog is open, its close does it
  }, [list, deleting, focusReplacement]);

  function setError(id: string, message: string | null) {
    setErrors((cur) => {
      if (!message && !cur.has(id)) return cur;
      const next = new Map(cur);
      if (message) next.set(id, message);
      else next.delete(id);
      return next;
    });
  }

  /** Optimistic change of one status, confirmed by the echo or rolled back with the row's error. */
  async function patch(st: Status, change: Partial<NewStatus>): Promise<boolean> {
    const cmid = newMutationId();
    setError(st.id, null);
    sync.applyOptimistic(cmid, (s) => ({ ...s, statuses: s.statuses.map((x) => (x.id === st.id ? { ...x, ...change } : x)) }));
    try {
      await patchStatus(st.id, change, cmid);
      sync.confirm(cmid);
      if (change.category) void qc.invalidateQueries({ queryKey: statusUsageKey(projectId) });
      return true;
    } catch (err) {
      sync.rollback(cmid);
      setError(st.id, msg(err));
      return false;
    }
  }

  async function reorder(st: Status, to: number, dir?: "up" | "down") {
    const current = list.map((s) => s.id);
    const ids = moveIds(current, st.id, to);
    if (ids === current) return;
    const cmid = newMutationId();
    setError(st.id, null);
    if (dir) focusAfter.current = { id: st.id, dir }; // before the patch re-renders the list
    sync.applyOptimistic(cmid, (s) => ({ ...s, statuses: withOrder(s.statuses, ids) }));
    setAnnounce(`${st.name} sekarang di posisi ${to + 1} dari ${ids.length}.`);
    try {
      await reorderStatuses(projectId, ids, cmid);
      sync.confirm(cmid);
    } catch (err) {
      sync.rollback(cmid);
      setError(st.id, msg(err));
      setAnnounce("");
    }
  }

  async function remove(st: Status, moveTo: string | null) {
    focusAfterDelete.current = { id: st.id, index: list.findIndex((s) => s.id === st.id) };
    try {
      await deleteStatus(st.id, moveTo, newMutationId());
    } catch (err) {
      focusAfterDelete.current = null;
      throw err; // shown in the dialog
    }
    // The row leaves with the status.updated echo.
    setDeleting(null);
    setError(st.id, null);
    void qc.invalidateQueries({ queryKey: statusUsageKey(projectId) });
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const nameOf = (id: string | number) => list.find((s) => s.id === id)?.name ?? "";
  const posOf = (id: string | number | undefined) => list.findIndex((s) => s.id === id) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `${nameOf(active.id)} diangkat, posisi ${posOf(active.id)} dari ${list.length}.`,
    onDragOver: ({ active, over }) => (over ? `${nameOf(active.id)} di posisi ${posOf(over.id)} dari ${list.length}.` : undefined),
    onDragEnd: ({ active, over }) => (over ? `${nameOf(active.id)} dijatuhkan di posisi ${posOf(over.id)} dari ${list.length}.` : undefined),
    onDragCancel: ({ active }) => `Batal. ${nameOf(active.id)} kembali ke posisi ${posOf(active.id)}.`,
  };

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const st = list.find((s) => s.id === active.id);
    const to = list.findIndex((s) => s.id === over.id);
    if (st && to >= 0) void reorder(st, to);
  }

  const counts = usage.data;
  const loading = !ready || (usage.isPending && !counts);
  const deletingStatus = deleting ? list.find((s) => s.id === deleting) : undefined;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h3 id={headingId} className="text-lg font-semibold">
        Status
      </h3>
      <p className="text-sm text-muted">Urutan status di sini adalah urutan kolom di papan.</p>
      <details className="group text-sm">
        <summary className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-control font-semibold text-accent-text md:min-h-9">
          <ChevronRight aria-hidden className="size-4 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
          Arti kategori
        </summary>
        <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 rounded-card border border-border bg-surface p-3 sm:grid-cols-[max-content_1fr]">
          {CATEGORY_ORDER.map((c) => (
            <div key={c} className="contents">
              <dt className="font-semibold">{CATEGORY_LABEL[c]}</dt>
              <dd className="text-muted max-sm:mb-1">{CATEGORY_HELP[c]}</dd>
            </div>
          ))}
        </dl>
      </details>
      {mode !== "admin" && <p className="text-sm font-semibold text-text">{NOTE[mode]}</p>}

      {loading ? (
        <ul aria-label="Memuat status" aria-busy className="divide-y divide-border rounded-card border border-border bg-surface">
          {[0, 1, 2, 3, 4].map((i) => (
            <li key={i} data-status-skeleton className="flex items-center gap-3 px-4 py-3">
              <span className="size-5 shrink-0 animate-pulse rounded-full bg-muted/20 motion-reduce:animate-none" />
              <span className="h-5 flex-1 animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none" />
              <span className="hidden h-5 w-40 animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none md:block" />
              <span className="h-5 w-14 animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none" />
            </li>
          ))}
        </ul>
      ) : usage.isError && !counts ? (
        <div className="flex flex-col items-start gap-2 rounded-card border border-border bg-surface p-4">
          <p role="alert" className="font-semibold text-danger">
            Status tidak bisa dimuat.
          </p>
          <Button variant="secondary" onClick={() => void usage.refetch()} loading={usage.isFetching}>
            Coba lagi
          </Button>
        </div>
      ) : editable ? (
        <fieldset disabled={resyncing} className={cn("flex min-w-0 flex-col gap-3", resyncing && "opacity-60")}>
          <legend className="sr-only">Ubah status</legend>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onDragEnd}
            accessibility={{ announcements, screenReaderInstructions: SCREEN_READER_INSTRUCTIONS }}
          >
            <SortableContext items={list.map((s) => s.id)} strategy={verticalListSortingStrategy}>
              <ul aria-label="Daftar status" className="divide-y divide-border rounded-card border border-border bg-surface">
                {list.map((st, i) => (
                  <StatusRow
                    key={st.id}
                    status={st}
                    usage={counts?.get(st.id)}
                    first={i === 0}
                    last={i === list.length - 1}
                    error={errors.get(st.id) ?? null}
                    onPatch={(change) => patch(st, change)}
                    onError={(m) => setError(st.id, m)}
                    onMove={(dir) => void reorder(st, dir === "up" ? i - 1 : i + 1, dir)}
                    onDelete={() => {
                      setDeleting(st.id);
                      void qc.invalidateQueries({ queryKey: statusUsageKey(projectId) }); // fresh counts for the dialog
                    }}
                  />
                ))}
              </ul>
            </SortableContext>
          </DndContext>
          <p role="status" data-status-announce className="sr-only">
            {announce}
          </p>
          <AddStatus projectId={projectId} count={list.length} />
        </fieldset>
      ) : (
        <ul aria-label="Daftar status" className="divide-y divide-border rounded-card border border-border bg-surface">
          {list.map((st) => (
            <li key={st.id} data-status-row={st.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
              <span aria-hidden style={{ backgroundColor: st.color }} className="size-4 shrink-0 rounded-full" />
              <span className="min-w-0 flex-1 truncate font-semibold">{st.name}</span>
              <span className="text-sm text-muted max-md:order-last max-md:basis-full max-md:pl-7">{CATEGORY_LABEL[st.category]}</span>
              <span className="w-16 text-right text-sm text-muted tabular-nums">{counts?.get(st.id)?.items ?? 0} task</span>
            </li>
          ))}
        </ul>
      )}

      {deletingStatus && (
        <DeleteStatusDialog
          status={deletingStatus}
          statuses={list}
          // Wait for a fresh count while one is loading: a stale 0 would delete without moving real tasks.
          usage={usage.isFetching ? undefined : (counts?.get(deletingStatus.id) ?? { status_id: deletingStatus.id, items: 0, archived: 0 })}
          onDelete={(moveTo) => remove(deletingStatus, moveTo)}
          onClose={() => setDeleting(null)}
          onCloseAutoFocus={(e) => {
            if (!focusAfterDelete.current) return; // cancelled: back to its ⋯
            e.preventDefault();
            focusReplacement(); // else when the echo removes the row
          }}
        />
      )}
    </section>
  );
}

/** CSS.escape where it exists (not in every test DOM); ids are uuids anyway. */
function cssEscape(s: string): string {
  return typeof globalThis.CSS?.escape === "function" ? globalThis.CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

interface StatusRowProps {
  status: Status;
  usage: StatusUsage | undefined;
  first: boolean;
  last: boolean;
  error: string | null;
  onPatch: (change: Partial<NewStatus>) => Promise<boolean>;
  onError: (message: string | null) => void;
  onMove: (dir: "up" | "down") => void;
  onDelete: () => void;
}

function StatusRow({ status: st, usage, first, last, error, onPatch, onError, onMove, onDelete }: StatusRowProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: st.id });
  const [draft, setDraft] = useState<string | null>(null);
  const refused = useRef<string | null>(null);
  const [colorOpen, setColorOpen] = useState(false);
  const [color, setColor] = useState(st.color);
  const [savingColor, setSavingColor] = useState(false);
  const ids = useId();
  const helpId = `${ids}-help`;
  const lockedId = `${ids}-locked`;
  const errorId = `${ids}-error`;
  const colorPanel = `${ids}-color`;
  const items = usage?.items ?? 0;
  const locked = items > 0;
  // Category help per row only where it warns (the rest is under "Arti kategori").
  const awaiting = st.category === "awaiting_confirmation";

  async function commitName() {
    if (draft === null) return;
    const name = draft.trim();
    if (name === st.name) {
      setDraft(null);
      if (refused.current !== null) {
        refused.current = null; // back to the saved name: the refusal no longer applies
        onError(null);
      }
      return;
    }
    if (!name) {
      setDraft(null);
      return onError("Nama status wajib diisi.");
    }
    // Already refused: keep it and its error until it is edited (no identical retry on every blur).
    if (name === refused.current) return;
    setDraft(null);
    const ok = await onPatch({ name });
    refused.current = ok ? null : name;
    if (!ok) setDraft(name); // the refused name stays in the input next to its error
  }

  async function saveColor() {
    if (color.toLowerCase() === st.color.toLowerCase()) return setColorOpen(false);
    setSavingColor(true);
    const ok = await onPatch({ color });
    setSavingColor(false);
    if (ok) setColorOpen(false);
  }

  const swatch = colorName(st.color) ?? "warna khusus";

  return (
    <li
      ref={setNodeRef}
      data-status-row={st.id}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("relative flex flex-col gap-2 bg-surface px-3 py-3 md:px-4", isDragging && "z-10 rounded-card shadow-lg ring-2 ring-accent/40")}
    >
      <div className="flex flex-wrap items-center gap-2 md:flex-nowrap">
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={`Urutkan ${st.name}`}
          className={cn(iconButton, "cursor-grab touch-none active:cursor-grabbing max-md:hidden")}
        >
          <GripVertical aria-hidden className="size-4" />
        </button>
        <button
          type="button"
          aria-label={`Warna ${st.name}: ${swatch}`}
          aria-expanded={colorOpen}
          aria-controls={colorPanel}
          onClick={() => {
            setColor(st.color);
            setColorOpen((o) => !o);
          }}
          className={cn(iconButton, "hover:bg-bg")}
        >
          <span aria-hidden style={{ backgroundColor: st.color }} className="size-5 rounded-full ring-1 ring-inset ring-black/10" />
        </button>
        <input
          aria-label={`Nama status ${st.name}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          value={draft ?? st.name}
          maxLength={MAX_STATUS_NAME}
          onFocus={() => setDraft((d) => d ?? st.name)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commitName()}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void commitName();
            } else if (e.key === "Escape" && draft !== null && draft !== st.name) {
              e.preventDefault();
              setDraft(st.name);
              if (refused.current !== null) {
                refused.current = null; // back to the saved name: the refusal and its error go too
                onError(null);
              }
            }
          }}
          className="min-h-11 min-w-0 flex-1 rounded-control border border-transparent bg-transparent px-2 text-base font-semibold text-text hover:border-border focus:border-border-strong md:min-h-9"
        />
        <span className="shrink-0 text-right text-sm text-muted tabular-nums md:order-1 md:w-16">{items} task</span>
        <StatusMenu name={st.name} onDelete={onDelete} />
        <div className="flex w-full items-center gap-2 md:contents">
          <select
            aria-label={`Kategori ${st.name}`}
            aria-describedby={[st.category === "awaiting_confirmation" ? helpId : null, locked ? lockedId : null].filter(Boolean).join(" ") || undefined}
            value={st.category}
            disabled={locked}
            onChange={(e) => void onPatch({ category: e.target.value as StatusCategory })}
            className={cn(selectClass, "min-w-0 flex-1 md:w-48 md:flex-none")}
          >
            {CATEGORY_ORDER.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
          <button type="button" data-reorder="up" aria-label={`Naikkan ${st.name}`} disabled={first} onClick={() => onMove("up")} className={cn(iconButton, "md:hidden")}>
            <ArrowUp aria-hidden className="size-4" />
          </button>
          <button type="button" data-reorder="down" aria-label={`Turunkan ${st.name}`} disabled={last} onClick={() => onMove("down")} className={cn(iconButton, "md:hidden")}>
            <ArrowDown aria-hidden className="size-4" />
          </button>
        </div>
      </div>
      {(awaiting || locked) && (
        <div className="flex flex-col gap-0.5 text-xs text-muted md:pl-24">
          {awaiting && <p id={helpId}>{CATEGORY_HELP[st.category]}</p>}
          {locked && <p id={lockedId}>{NOT_EMPTY_HELP}</p>}
        </div>
      )}
      {colorOpen && (
        <div id={colorPanel} className="flex flex-col gap-3 rounded-control border border-border bg-bg p-3 md:ml-24">
          <ColorPicker value={color} onChange={setColor} label={`Warna ${st.name}`} />
          <div className="flex gap-2">
            <Button onClick={() => void saveColor()} loading={savingColor}>
              Simpan
            </Button>
            <Button variant="secondary" onClick={() => setColorOpen(false)} disabled={savingColor}>
              Batal
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p id={errorId} role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger md:ml-24">
          {error}
        </p>
      )}
    </li>
  );
}

function StatusMenu({ name, onDelete }: { name: string; onDelete: () => void }) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger data-status-menu aria-label={`Aksi lain untuk ${name}`} className={cn(iconButton, "md:order-last")}>
        <MoreHorizontal aria-hidden className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-44 rounded-card border border-border bg-surface p-1 shadow-card">
          <Menu.Item
            onSelect={onDelete}
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold text-danger outline-none data-[highlighted]:bg-danger-bg md:min-h-9"
          >
            <Trash2 aria-hidden className="size-4" />
            Hapus
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** "+ Tambah status": name, category (default Sedang dikerjakan) and colour; the api places it after the last status of its category. */
function AddStatus({ projectId, count }: { projectId: string; count: number }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<StatusCategory>(DEFAULT_NEW_CATEGORY);
  const [color, setColor] = useState(DEFAULT_LABEL_COLOR);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const ids = useId();
  const full = count >= MAX_STATUSES;

  function close() {
    setOpen(false);
    setName("");
    setCategory(DEFAULT_NEW_CATEGORY);
    setColor(DEFAULT_LABEL_COLOR);
    setError(null);
    requestAnimationFrame(() => trigger.current?.focus());
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (!name.trim()) return setError("Nama status wajib diisi.");
    setBusy(true);
    try {
      // The new row arrives with the status.updated echo.
      await createStatus(projectId, { name: name.trim(), category, color }, newMutationId());
      close();
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <Button ref={trigger} variant="secondary" disabled={full} onClick={() => setOpen(true)} aria-describedby={full ? `${ids}-full` : undefined}>
          <Plus aria-hidden className="size-4" />
          Tambah status
        </Button>
        {full && (
          <p id={`${ids}-full`} className="text-sm text-muted">
            Maksimal 20 status per proyek.
          </p>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Status baru" className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
      <h4 className="font-semibold">Status baru</h4>
      <Input label="Nama status" value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_STATUS_NAME} autoFocus />
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-cat`} className="text-sm font-semibold">
          Kategori
        </label>
        <select
          id={`${ids}-cat`}
          aria-describedby={`${ids}-cat-help`}
          value={category}
          onChange={(e) => setCategory(e.target.value as StatusCategory)}
          className={cn(selectClass, "md:min-h-10")}
        >
          {CATEGORY_ORDER.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_LABEL[c]}
            </option>
          ))}
        </select>
        <p id={`${ids}-cat-help`} className="text-xs text-muted">
          {CATEGORY_HELP[category]}
        </p>
      </div>
      <ColorPicker value={color} onChange={setColor} label="Warna status" />
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" loading={busy}>
          Tambah
        </Button>
        <Button variant="secondary" onClick={close} disabled={busy}>
          Batal
        </Button>
      </div>
    </form>
  );
}
