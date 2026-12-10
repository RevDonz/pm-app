"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, apiFetch } from "@/lib/api";
import { presenceText } from "@/lib/itemFields";
import type { SyncEvent } from "@/lib/sync/ProjectSync";
import type { useProject } from "@/lib/sync/useProject";
import type { Activity as ActivityRow, Comment, Item } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { Dialog } from "@/components/ui/Dialog";
import { Activity } from "./Activity";
import { BugFields } from "./BugFields";
import { DescriptionEditor } from "./Editor";
import { Fields, TitleField } from "./Fields";
import { useItemPatch } from "./useItemPatch";

type ProjectState = ReturnType<typeof useProject>;

const NO_ACTIVITY: ActivityRow[] = [];

export interface ItemPanelProps {
  /** `KEY-N` from the `item` search param. */
  itemKey: string;
  project: ProjectState;
  onClose: () => void;
}

/**
 * Detail panel of one item: a right sheet on desktop, full screen on phones.
 * Resolved from the live snapshot by key; everything it edits goes through the
 * same optimistic path as the board.
 */
export function ItemPanel({ itemKey, project, onClose }: ItemPanelProps) {
  const item = useMemo(() => {
    for (const it of project.items.values()) if (it.key === itemKey) return it;
    return undefined;
  }, [project.items, itemKey]);

  // The panel is driven by the URL, so Radix has no trigger to give focus back to: remember the opener.
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  const itemId = item?.id;

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={item ? `${item.key} ${item.title}` : itemKey}
      hideTitle
      variant="sheet"
      className="overflow-y-auto"
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        const card = itemId ? document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"] a`) : null;
        const target = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : card;
        target?.focus();
      }}
      onEscapeKeyDown={(e) => {
        // Esc belongs to an open mention list or a title being edited, not to the panel.
        if ((e.target as HTMLElement | null)?.closest?.("[data-esc-scope]")) e.preventDefault();
      }}
    >
      {item ? (
        <PanelBody key={item.id} item={item} project={project} />
      ) : (
        <p role="status" className="mt-16 text-center text-lg font-semibold">
          Task tidak ditemukan
        </p>
      )}
    </Dialog>
  );
}

/** Fetches GET /api/items/{id} and seeds comments and activity, again after every resync. */
function useSeedDetail(project: ProjectState, itemId: string) {
  const { sync } = project;
  const live = project.status === "ready" && !project.resyncing;
  const [seeded, setSeeded] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!live) return;
    const ctl = new AbortController();
    apiFetch<{ item: Item; comments: Comment[]; activity: ActivityRow[] }>(`/api/items/${encodeURIComponent(itemId)}`, {
      signal: ctl.signal,
      timeoutMs: 15_000,
    })
      .then((d) => {
        sync.seedItemDetail(itemId, { comments: d.comments, activity: d.activity });
        setSeeded(true);
        setFailed(null);
      })
      .catch((err) => {
        if (ctl.signal.aborted) return;
        setFailed(err instanceof ApiError ? err.message : "Gagal memuat detail task");
      });
    return () => ctl.abort();
  }, [live, itemId, sync, attempt]);

  return { seeded, failed, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}

function PanelBody({ item, project }: { item: Item; project: ProjectState }) {
  const me = useUser();
  const { sync, members, labels, statuses, resyncing, presence, setOpenItem } = project;
  const patch = useItemPatch(sync, item.id);
  const seed = useSeedDetail(project, item.id);
  const status = statuses.find((s) => s.id === item.status_id);

  // Presence: this panel is the open item while it is mounted.
  useEffect(() => {
    setOpenItem(item.id);
    return () => setOpenItem(null);
  }, [item.id, setOpenItem]);

  // Who last changed this item from another session (named in the editor notices).
  const [remoteActor, setRemoteActor] = useState<string | null>(null);
  useEffect(
    () =>
      sync.onRemoteChange((e: SyncEvent) => {
        if (e.type === "item.updated" && e.entity_id === item.id) setRemoteActor(e.actor_user_id);
      }),
    [sync, item.id],
  );
  const remoteName = remoteActor ? (members.find((m) => m.id === remoteActor)?.name ?? null) : null;

  const others = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const u of presence) {
      if (u.item_id !== item.id || u.user_id === me.id || seen.has(u.user_id)) continue;
      seen.add(u.user_id);
      const m = members.find((x) => x.id === u.user_id);
      if (m) names.push(m.name);
    }
    return names;
  }, [presence, members, item.id, me.id]);
  const presenceLine = presenceText(others);

  const current = useCallback(() => sync.getState().items.get(item.id), [sync, item.id]);
  const activity = project.activity.get(item.id) ?? NO_ACTIVITY;
  const ctx = useMemo(() => ({ members, statuses, labels }), [members, statuses, labels]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 pr-14 md:p-6 md:pr-14" aria-busy={resyncing || undefined}>
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <span className="font-semibold">{item.key}</span>
          {status && <Chip>{status.name}</Chip>}
        </div>
        <TitleField item={item} save={patch.save} error={patch.errors.title} disabled={resyncing} />
        {presenceLine && (
          <p role="status" className="text-sm text-muted">
            {presenceLine}
          </p>
        )}
        {resyncing && (
          <p role="status" className="text-xs font-semibold text-muted">
            Menyinkronkan…
          </p>
        )}
      </header>

      <Fields item={item} members={members} labels={labels} current={current} save={patch.save} errors={patch.errors} disabled={resyncing} />
      {item.type === "bug" && <BugFields item={item} save={patch.save} error={patch.errors.bug} disabled={resyncing} />}
      <DescriptionEditor item={item} members={members} sync={sync} remoteName={remoteName} disabled={resyncing} />

      {seed.failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control bg-danger-bg px-3 py-2 text-sm text-danger">
          <span className="font-semibold">{seed.failed}</span>
          <Button variant="secondary" onClick={seed.retry}>
            Coba lagi
          </Button>
        </div>
      ) : (
        <Activity rows={activity} ctx={ctx} loading={!seed.seeded} />
      )}
    </div>
  );
}
