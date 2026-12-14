"use client";

import { useId, useMemo, useState } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import { PATCH_TIMEOUT_MS } from "@/components/item/useItemPatch";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { ApiError, apiFetch, newMutationId, isProjectBusy } from "@/lib/api";
import { localTaskMatches } from "@/lib/palette";
import { patchItem, type ProjectSync } from "@/lib/sync/ProjectSync";
import type { Cycle, Item, Status } from "@/lib/types";
import { useSheetProps } from "./CycleDialog";

/** Rows listed at once; the search narrows the rest. */
const SHOWN = 50;
const PARALLEL = 4;
const CLOSED = new Set(["done", "cancelled"]);

/** Where the picked tasks go: a cycle (below) or a module (T33). */
export interface AddTarget {
  name: string;
  /** Already in the target: not offered. */
  has: (it: Item) => boolean;
  /** The PATCH body, also the optimistic patch, that puts task `id` in the target (read when it is sent). */
  change: (id: string) => Partial<Item>;
  /** A chip next to a task ("Di Sprint 11"), or null. */
  chip?: (it: Item) => string | null;
  /** Shown when every task of the board is in already. */
  allIn: string;
}

interface PickerProps {
  onOpenChange: (open: boolean) => void;
  target: AddTarget;
  items: ReadonlyMap<string, Item>;
  statuses: Status[];
  sync: ProjectSync;
  onAdded: (n: number) => void;
}

/**
 * Tambah task: pick several tasks of the board and put them in the target, one
 * optimistic PATCH each (there is no bulk endpoint; the echo of each
 * item.updated confirms it). Open tasks first, newest first.
 */
export function TaskPickerDialog({ open, ...props }: PickerProps & { open: boolean }) {
  const sheet = useSheetProps();
  return (
    <Dialog open={open} onOpenChange={props.onOpenChange} title={`Tambah task ke ${props.target.name}`} description="Pilih task dari papan." {...sheet}>
      {open && <Picker {...props} />}
    </Dialog>
  );
}

/**
 * Tambah task (spec §5.7) of a cycle: PATCH {cycle_id}; a task in another
 * cycle shows that cycle and moves out of it.
 */
export function AddTasksDialog({
  cycle,
  cycles,
  ...props
}: Omit<PickerProps, "target"> & { open: boolean; cycle: Cycle; cycles: ReadonlyMap<string, Cycle> }) {
  const target = useMemo<AddTarget>(
    () => ({
      name: cycle.name,
      has: (it) => it.cycle_id === cycle.id,
      change: () => ({ cycle_id: cycle.id }),
      chip: (it) => {
        const other = it.cycle_id ? cycles.get(it.cycle_id) : undefined;
        return other ? `Di ${other.name}` : null;
      },
      allIn: "Semua task di papan sudah ada di siklus ini.",
    }),
    [cycle.id, cycle.name, cycles],
  );
  return <TaskPickerDialog {...props} target={target} />;
}

function Picker({ onOpenChange, target, items, statuses, sync, onAdded }: PickerProps) {
  const uid = useId();
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses]);

  const pool = useMemo(() => [...items.values()].filter((it) => !isTempItem(it) && !target.has(it)), [items, target]);
  const rows = useMemo(() => {
    if (q.trim() !== "") return localTaskMatches(pool, q, SHOWN);
    const closed = (it: Item) => (CLOSED.has(status.get(it.status_id)?.category ?? "") ? 1 : 0);
    return [...pool].sort((a, b) => closed(a) - closed(b) || b.number - a.number).slice(0, SHOWN);
  }, [pool, q, status]);

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  async function add() {
    const ids = [...picked].filter((id) => items.has(id));
    if (ids.length === 0) return;
    setBusy(true);
    setError(null);
    const failed: { id: string; message: string }[] = [];
    const one = async (id: string) => {
      const cmid = newMutationId();
      const change = target.change(id);
      sync.applyOptimistic(cmid, patchItem(id, change));
      try {
        const dto = await apiFetch<Item>(`/api/items/${encodeURIComponent(id)}`, { method: "PATCH", mutationId: cmid, timeoutMs: PATCH_TIMEOUT_MS, json: change });
        sync.confirm(cmid, { item: dto });
      } catch (err) {
        sync.rollback(cmid);
        failed.push({ id, message: err instanceof ApiError && ((err.status >= 400 && err.status < 500) || isProjectBusy(err)) ? err.message : "Gagal menyimpan perubahan" });
      }
    };
    const queue = [...ids];
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await one(id);
    }));
    setBusy(false);
    const added = ids.length - failed.length;
    if (failed.length === 0) {
      onOpenChange(false);
      onAdded(added);
      return;
    }
    // The ones that went in leave the list; the failed ones stay picked next to the reason.
    setPicked(new Set(failed.map((f) => f.id)));
    setError(`${failed.length} task gagal ditambahkan: ${failed[0].message}`);
    if (added > 0) onAdded(added);
  }

  const listId = `${uid}-list`;
  return (
    <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-q`} className="text-sm font-semibold text-text">
          Cari task
        </label>
        <input
          id={`${uid}-q`}
          type="search"
          value={q}
          autoComplete="off"
          aria-controls={listId}
          placeholder="Kode atau judul"
          onChange={(e) => setQ(e.target.value)}
          className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text placeholder:text-muted md:min-h-10"
        />
      </div>
      {pool.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">{target.allIn}</p>
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">Tidak ada task yang cocok.</p>
      ) : (
        <ul id={listId} aria-label="Task di papan" className="-mx-1 flex max-h-80 min-h-0 flex-col overflow-y-auto max-md:max-h-none max-md:flex-1">
          {rows.map((it) => {
            const chip = target.chip?.(it) ?? null;
            const st = status.get(it.status_id);
            return (
              <li key={it.id}>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-control px-1 py-1.5 hover:bg-bg">
                  <input type="checkbox" checked={picked.has(it.id)} disabled={busy} onChange={() => toggle(it.id)} className="size-5 shrink-0 accent-[var(--color-accent-text)]" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-base text-text">{it.title}</span>
                    <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                      <span className="font-semibold">{it.key}</span>
                      {st && <span>· {st.name}</span>}
                      {chip && <Chip>{chip}</Chip>}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {pool.length > SHOWN && q.trim() === "" && <p className="text-xs text-muted">{SHOWN} task terbaru ditampilkan. Cari untuk menemukan yang lain.</p>}
      <FormError message={error} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span role="status" className="mr-auto text-sm text-muted">
          {picked.size > 0 ? `${picked.size} dipilih` : ""}
        </span>
        <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
          Batal
        </Button>
        <Button onClick={() => void add()} loading={busy} disabled={picked.size === 0}>
          {picked.size > 0 ? `Tambahkan ${picked.size} task` : "Tambahkan"}
        </Button>
      </div>
    </div>
  );
}
