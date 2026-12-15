"use client";

import { Globe, Upload as UploadIcon, X } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError } from "@/lib/api";
import { retryNow } from "@/lib/sync/socket";
import { RECOVERED_TEXT, SYS_TEXT } from "@/lib/sysbar";
import { commentsOf } from "@/lib/comments";
import { announceArchived, archiveBlockReason, archiveItem } from "@/lib/archive";
import { deleteItem } from "@/lib/deleteItem";
import { focusMain } from "@/lib/focusMain";
import { presenceText } from "@/lib/itemFields";
import { sortedStatuses } from "@/lib/board";
import { NOT_FOUND, useItemLookup } from "@/lib/lookup";
import { defaultSections, readSectionChoices, saveSectionChoice, sectionFromHash, type SectionKey } from "@/lib/panelSections";
import { inIntake, itemReadOnly, relationsWritable } from "@/lib/readOnly";
import { intakeChip } from "@/lib/intake"; // --- T31
import { showSnackbar } from "@/lib/snackbar";
import { SnackbarHost } from "@/components/ui/Snackbar";
import { copyTaskLink } from "@/lib/taskLink";
import { childrenOf, isBlocked } from "@/lib/subtasks";
import type { SyncEvent } from "@/lib/sync/ProjectSync";
import type { useProject } from "@/lib/sync/useProject";
import type { Activity as ActivityRow, Item } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { useRecovered, useSysMessage } from "@/components/shell/SystemBar";
import { BlockedChip } from "@/components/board/MetaChips";
import { useCreateItem } from "@/components/board/useCreateItem";
import { RouteProjectContext } from "@/components/project/routeProject";
import { Activity } from "./Activity";
import { ArchivedBanner } from "./ArchivedBanner";
import { AttachmentsSection, AttachNotice } from "./AttachmentsSection";
import { BugFields } from "./BugFields";
import { Comments } from "./Comments";
import { DescriptionEditor } from "./Editor";
import { Fields, TitleField } from "./Fields";
import { ItemActionsMenu } from "./ItemActionsMenu";
import { PanelSection } from "./PanelSection";
import { MakeSubtaskDialog, ParentRow } from "./ParentRow";
import { TaskShareDialog } from "./TaskShareDialog";
import { RelationsSection } from "./RelationsSection";
import { SubtasksSection } from "./SubtasksSection";
import { RequesterSection } from "./RequesterSection";
import { DeleteTaskDialog, type DeleteTaskState } from "./DeleteTaskDialog";
import { discardDraft } from "@/lib/descriptionDraft";
import { loadItemDetail, useItemDescription } from "./useItemDescription";
import { useItemPatch } from "./useItemPatch";
import { usePasteToAttach } from "./usePasteToAttach";

type ProjectState = ReturnType<typeof useProject>;

const NO_ACTIVITY: ActivityRow[] = [];

type DirtyKind = "description" | "comment" | "requester";
type DirtyKinds = Record<DirtyKind, boolean>;
const NO_DIRTY: DirtyKinds = { description: false, comment: false, requester: false };

export interface ItemPanelProps {
  /** `KEY-N` from the `item` search param. */
  itemKey: string;
  project: ProjectState;
  onClose: () => void;
  /** Points the URL back at another item (when a switch is declined). */
  onOpenKey: (key: string) => void;
  /** Link to another item's panel (parent, sub-tasks); defaults to `?item=KEY`. */
  hrefFor?: (item: Item) => string;
  /** Opens another item on a plain click (see Card's onOpen). */
  onOpen?: (item: Item) => void;
  // --- T31
  /**
   * The Intake page (spec §5.5): `bar` is the action bar of the shown request;
   * `inline` (≥ 1280 px) puts the panel in the page's split view, non-modal,
   * with the bar on top; otherwise it is the usual sheet with the bar sticky at its foot.
   */
  intake?: { bar: (item: Item) => ReactNode; inline: boolean };
  // --- end T31
}

/**
 * Detail panel of one item: a right sheet on desktop, full screen on phones.
 * Resolved from the live snapshot by key; everything it edits goes through the
 * same optimistic path as the board. Unsaved description text is never dropped
 * silently: every way out (Esc, overlay, close button, another ?item=) asks first.
 * The same goes for a comment that was typed but not sent.
 */
export function ItemPanel({ itemKey, project, onClose, onOpenKey, hrefFor, onOpen, intake }: ItemPanelProps) {
  // The key being shown. It follows the URL, except that a dirty editor holds on until the user decides.
  const [shownKey, setShownKey] = useState(itemKey);
  const [dirtyKinds, setDirtyKinds] = useState<DirtyKinds>(NO_DIRTY);
  const dirty = dirtyKinds.description || dirtyKinds.comment || dirtyKinds.requester;
  const setKindDirty = useCallback(
    (kind: DirtyKind, on: boolean) => setDirtyKinds((cur) => (cur[kind] === on ? cur : { ...cur, [kind]: on })),
    [],
  );
  const [closing, setClosing] = useState(false);
  // "Hapus task": the item being confirmed, then deleted (optimistic: it leaves the board at once).
  const [deleting, setDeleting] = useState<DeleteTaskState | null>(null);
  // "Arsipkan": the task leaves the board at once and the panel closes; no lookup of it meanwhile.
  const [archiving, setArchiving] = useState(false);
  if (itemKey !== shownKey && !dirty) setShownKey(itemKey);
  const switching = itemKey !== shownKey && dirty;

  // The live copy: on the board, or an open intake request ("?item=tk-7" works too: keys are upper case).
  const storeItem = useMemo(() => {
    const key = shownKey.toUpperCase();
    for (const m of [project.items, project.intake]) for (const it of m.values()) if (it.key === key) return it;
    return undefined;
  }, [project.items, project.intake, shownKey]);
  // Not in the store (archived, a declined request, a key typed into the URL): the lookup cache, never the store,
  // asked afresh each time (a task that just left the board must not show an older cached copy).
  // Not while deleting: the optimistic delete takes it off the board before the server has.
  const lookup = useItemLookup(storeItem || deleting || archiving ? null : shownKey, { fresh: true });
  const projectId = project.project?.id;
  const lookedUp = lookup.status === "found" && (!projectId || lookup.data.project.id === projectId) ? lookup.data.item : undefined;
  // Once found, a copy the store holds live (it came back meanwhile) wins over the lookup's.
  const looked = lookedUp && (project.items.get(lookedUp.id) ?? project.intake.get(lookedUp.id) ?? lookedUp);
  // While the lookup runs (a task archived under the open panel), keep showing the last copy instead of a flash.
  const [last, setLast] = useState<Item | undefined>(undefined);
  const resolved = storeItem ?? looked;
  if (resolved && resolved !== last) setLast(resolved);
  const item = resolved ?? (lookup.status === "loading" && last?.key === shownKey ? last : undefined);

  // The panel is driven by the URL, so Radix has no trigger to give focus back to: remember the opener.
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  const itemId = item?.id;
  // The column to land on once the panel closes on a task that left the board (the last copy shown: an archived
  // task is no longer resolved by then).
  const statusId = (item ?? last)?.status_id;

  const user = useUser();
  const requestClose = () => (dirty ? setClosing(true) : onClose());
  const discard = () => {
    if (dirtyKinds.description && itemId) discardDraft(itemId, user.id);
    setDirtyKinds(NO_DIRTY);
    if (switching) setShownKey(itemKey);
    else {
      setClosing(false);
      onClose();
    }
  };
  const keepEditing = () => {
    setClosing(false);
    if (switching) onOpenKey(shownKey);
  };
  const confirmDelete = async () => {
    if (!deleting || deleting.busy) return;
    setDeleting({ ...deleting, busy: true, error: null });
    const res = await deleteItem(project.sync, deleting.item.id);
    if (res.ok) {
      setDeleting(null);
      setDirtyKinds(NO_DIRTY);
      onClose();
    } else {
      setDeleting((cur) => cur && { ...cur, busy: false, error: res.message });
    }
  };

  const archive = async (it: Item) => {
    if (archiving) return;
    setArchiving(true);
    // Optimistic: the card is gone from the board before the panel closes (lib/archive).
    const done = archiveItem(project.sync, it.id);
    setDirtyKinds(NO_DIRTY);
    onClose();
    const res = await done;
    if (res.ok) announceArchived(it);
    else showSnackbar({ text: res.message, statusId: it.status_id });
  };

  // --- T31: the panel's content, in the sheet or (Intake split view) inline.
  const intakeBar = intake && item ? { node: intake.bar(item), placement: intake.inline ? ("top" as const) : ("bottom" as const) } : undefined;
  const content = (
    <>
      <SysAnnouncer />
      {item ? (
        <PanelBody
          key={item.id}
          item={item}
          project={project}
          onDirtyChange={setKindDirty}
          onDelete={() => setDeleting({ item, busy: false, error: null })}
          onArchive={() => void archive(item)}
          hrefFor={hrefFor}
          onOpen={onOpen}
          intakeBar={intakeBar}
        />
      ) : archiving ? null : deleting?.busy ? (
        <p role="status" className="mt-16 text-center text-lg font-semibold">
          Menghapus {deleting.item.key}…
        </p>
      ) : lookup.status === "loading" ? (
        <p role="status" className="mt-16 text-center text-sm text-muted">
          Memuat task…
        </p>
      ) : lookup.status === "error" ? (
        <div role="alert" className="mt-16 flex flex-col items-center gap-3 text-center">
          <p className="text-lg font-semibold">{lookup.error}</p>
          <Button variant="secondary" onClick={lookup.retry}>
            Coba lagi
          </Button>
        </div>
      ) : (
        <p role="status" className="mt-16 text-center text-lg font-semibold">
          {NOT_FOUND}
        </p>
      )}
    </>
  );
  // --- end T31

  return (
    <>
      {intake?.inline ? (
        // --- T31: non-modal, in the Intake page's split view; the page around it stays usable.
        <section
          aria-label={item ? `${item.key} ${item.title}` : shownKey}
          data-intake-panel
          data-item-panel
          className="relative flex h-full min-h-0 flex-col overflow-hidden rounded-card border border-border bg-surface text-text shadow-card"
        >
          {content}
          <button
            type="button"
            aria-label="Tutup"
            onClick={requestClose}
            className="absolute right-3 top-3 z-30 inline-flex size-9 items-center justify-center rounded-control bg-surface text-muted hover:bg-bg hover:text-text"
          >
            <X aria-hidden className="size-4" />
          </button>
        </section>
      ) : (
      // (The sheet below is left at its old indentation on purpose: a small diff in a file other lanes edit.)
      <Dialog
        open
        onOpenChange={(open) => !open && requestClose()}
        title={item ? `${item.key} ${item.title}` : shownKey}
        hideTitle
        variant="sheet"
        className="overflow-y-auto"
        // Keyboard shortcuts (lib/shortcuts.ts): the task panel never blocks them, other dialogs do.
        data-item-panel=""
        onOpenAutoFocus={(e) => {
          // A phone keyboard must not pop up on every open: land on the heading instead.
          if (window.matchMedia("(max-width: 767px)").matches) {
            e.preventDefault();
            document.querySelector<HTMLElement>("[data-panel-heading]")?.focus();
          }
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const card = itemId ? document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"] a`) : null;
          // The card left the board (archived, deleted): its column's heading instead.
          const heading = statusId ? document.querySelector<HTMLElement>(`[data-column-heading="${CSS.escape(statusId)}"]`) : null;
          // In Tabel, Kalender and Gantt: the grid's tab stop, which moved on to the neighbouring task or stays on the day.
          const cell = document.querySelector<HTMLElement>('[role="grid"] :is([data-sheet-cell], [data-cal-day], [data-gantt-bar])[tabindex="0"]');
          const target = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : (card ?? heading ?? cell);
          // Nothing left to return to (archived from the List view): the main region.
          if (target) target.focus();
          else focusMain();
        }}
        onEscapeKeyDown={(e) => {
          // Esc belongs to an open mention list, a title being edited or unsaved description text, not to the panel.
          if ((e.target as HTMLElement | null)?.closest?.("[data-esc-scope]")) e.preventDefault();
        }}
      >
        {content}
        {/* The action snackbar renders here while the sheet is open (the modal hides the rest of the page). */}
        <SnackbarHost />
      </Dialog>
      )}
      {/* --- end T31 */}
      <DeleteTaskDialog state={deleting} onCancel={() => setDeleting(null)} onConfirm={() => void confirmDelete()} />
      <Dialog open={closing || switching} onOpenChange={(open) => !open && keepEditing()} title={discardTitle(dirtyKinds)} description={discardText(dirtyKinds)}>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={keepEditing}>
            Lanjut menyunting
          </Button>
          <Button variant="danger" onClick={discard}>
            Buang
          </Button>
        </div>
      </Dialog>
    </>
  );
}

function discardTitle(k: DirtyKinds): string {
  if (k.requester && !k.description && !k.comment) return "Buang perubahan pemohon?";
  if ([k.description, k.comment, k.requester].filter(Boolean).length > 1) return "Buang perubahan?";
  return k.comment ? "Buang komentar yang belum dikirim?" : "Buang perubahan deskripsi?";
}

function discardText(k: DirtyKinds): string {
  if (k.requester && !k.description && !k.comment) return "Nama atau email pemohon yang belum disimpan akan hilang.";
  if ([k.description, k.comment, k.requester].filter(Boolean).length > 1) {
    const parts = [k.description && "deskripsi yang belum disimpan", k.comment && "komentar yang belum dikirim", k.requester && "nama atau email pemohon yang belum disimpan"].filter(Boolean) as string[];
    const text = parts.join(", ").replace(/, ([^,]*)$/, " dan $1");
    return `${text[0].toUpperCase()}${text.slice(1)} akan hilang.`;
  }
  return k.comment ? "Komentar yang belum dikirim akan hilang." : "Deskripsi yang belum disimpan akan hilang.";
}

/**
 * The open sheet hides the rest of the app from screen readers, system bar
 * included: repeat its notice (and "Tersambung kembali.") in here.
 */
function SysAnnouncer() {
  const msg = useSysMessage();
  const recovered = useRecovered(msg);
  return (
    <p role="status" className="sr-only">
      {msg ? SYS_TEXT[msg] : recovered ? RECOVERED_TEXT : ""}
    </p>
  );
}

/** While the connection is failing: the bar's buttons are outside the panel's focus trap, so offer the retry in here too. */
export function SysFailingRow() {
  if (useSysMessage() !== "failing") return null;
  return (
    <div data-sys-failing className="flex flex-wrap items-center gap-2 rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg">
      <span className="min-w-0 flex-1 font-medium">{SYS_TEXT.failing}</span>
      <Button variant="secondary" onClick={retryNow}>
        Coba lagi
      </Button>
    </div>
  );
}

/**
 * Fetches GET /api/items/{id} and seeds comments and activity, again after
 * every resync. The response also seeds the description cache, and the
 * description (useItemDescription) joins this request instead of making its own.
 */
function useSeedDetail(project: ProjectState, itemId: string) {
  const { sync } = project;
  const live = project.status === "ready" && !project.resyncing;
  const [seeded, setSeeded] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    // fresh: a request still in flight from before a resync may predate the new snapshot.
    loadItemDetail(itemId, true).then(
      (d) => {
        if (cancelled) return;
        sync.seedItemDetail(itemId, { comments: d.comments, activity: d.activity });
        setSeeded(true);
        setFailed(null);
      },
      (err) => {
        if (cancelled) return;
        setFailed(err instanceof ApiError ? err.message : "Gagal memuat detail task");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [live, itemId, sync, attempt]);

  return { seeded, failed, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}

const OFFLINE_COMMENTS = "Anda sedang offline. Komentar akan dimuat saat koneksi kembali.";
const OFFLINE_ACTIVITY = "Anda sedang offline. Aktivitas akan dimuat saat koneksi kembali.";
const FAILED_COMMENTS = "Komentar belum bisa dimuat.";

function PanelBody({
  item,
  project,
  onDirtyChange,
  onDelete,
  onArchive,
  hrefFor,
  onOpen,
  intakeBar,
}: {
  item: Item;
  project: ProjectState;
  onDirtyChange: (kind: DirtyKind, dirty: boolean) => void;
  onDelete: () => void;
  onArchive: () => void;
  hrefFor?: (item: Item) => string;
  onOpen?: (item: Item) => void;
  /** --- T31: the Intake page's action bar, on top (split view) or sticky at the foot (sheet). */
  intakeBar?: { node: ReactNode; placement: "top" | "bottom" };
}) {
  const me = useUser();
  const { sync, members, labels, statuses, resyncing, presence, setOpenItem } = project;
  const patch = useItemPatch(sync, item.id);
  // Seed first: its request starts first, and the description joins it.
  const seed = useSeedDetail(project, item.id);
  const description = useItemDescription(item);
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

  // The live copy (board or intake request); a task opened through the lookup (archived) has none and is read-only.
  const current = useCallback(() => {
    const st = sync.getState();
    return st.items.get(item.id) ?? st.intake.get(item.id);
  }, [sync, item.id]);
  const activity = project.activity.get(item.id) ?? NO_ACTIVITY;
  const comments = useMemo(() => commentsOf(project.comments, item.id), [project.comments, item.id]);
  const onDescriptionDirty = useCallback((d: boolean) => onDirtyChange("description", d), [onDirtyChange]);
  const onRequesterDirty = useCallback((d: boolean) => onDirtyChange("requester", d), [onDirtyChange]);
  const onCommentDirty = useCallback((d: boolean) => onDirtyChange("comment", d), [onDirtyChange]);
  const ctx = useMemo(() => ({ members, statuses, labels }), [members, statuses, labels]);

  // An archived project (live, from the route) or an archived task (lib/readOnly, the palette's rule): the whole
  // panel is read-only (fields as text; only Unduh, Salin tautan and Pulihkan act).
  const route = useContext(RouteProjectContext);
  const projectArchived = route ? route.archived : !!project.project?.archived_at;
  const readOnly = itemReadOnly(item, projectArchived);
  const fase2 = project.fase2;
  const locked = resyncing || readOnly;
  const sysMsg = useSysMessage();
  // --- T31: an intake request (pending, snoozed, declined; spec §5.5): its state in place of the status chip;
  // no Status, Siklus, Modul, Sub-task or Relasi controls (the api answers 409 item_in_intake anyway).
  const request = inIntake(item);

  // Folding of the sections below the description (lib/panelSections). The panel is never server-rendered (the task
  // comes from the client's store), so storage is read right here and the first paint already has the user's choice.
  // A link into a section ("#komentar") shows it for this visit; the sheet's portal mounts its content after the
  // commit, so on a client navigation the URL is already written when this runs.
  const [linked] = useState(() => (typeof window === "undefined" ? null : sectionFromHash(window.location.hash)));
  const [open, setOpen] = useState<Record<SectionKey, boolean>>(() => {
    const phone = typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches;
    return { ...defaultSections(phone), ...readSectionChoices(), ...(linked && { [linked]: true }) };
  });
  // Only a press on a section's header is a choice to remember; opening one for an action (below) is not.
  const toggle = (k: SectionKey) => {
    saveSectionChoice(k, !open[k]);
    setOpen((o) => ({ ...o, [k]: !open[k] }));
  };
  const [addingSub, setAddingSub] = useState(false);
  const [makingSubtask, setMakingSubtask] = useState(false);

  const subtasks = useMemo(() => childrenOf(project.items, item.id), [project.items, item.id]);
  const parent = item.parent_id ? project.items.get(item.parent_id) : undefined;
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const blocked = useMemo(() => {
    const cats = new Map(statuses.map((st) => [st.id, st.category]));
    return isBlocked(item.id, project.relations, project.items, (id) => cats.get(id));
  }, [item.id, project.relations, project.items, statuses]);
  const projectRef = useMemo(
    () => project.project ?? { id: item.project_id, key: item.key.slice(0, item.key.lastIndexOf("-")), name: "", emoji: "" },
    [project.project, item.project_id, item.key],
  );
  const create = useCreateItem(projectRef, sync);
  // Same default status as the List's quick add: the first "unstarted" one.
  const firstUnstarted = useMemo(() => sortedStatuses(statuses).find((st) => st.category === "unstarted")?.id ?? null, [statuses]);
  const createSubtask = useCallback((text: string) => create(text, firstUnstarted, { parent_id: item.id }), [create, firstUnstarted, item.id]);

  // Attachments (spec §5.6): an image pasted anywhere in the panel, or files dropped on it, become attachments of
  // this task; never on a read-only task or before the api speaks protocol 3.
  const paste = usePasteToAttach(item.id, fase2 && !readOnly);
  const bodyRef = useRef<HTMLDivElement>(null);
  const revealAttachments = useCallback(() => setOpen((o) => (o.attachments ? o : { ...o, attachments: true })), []);
  const viewAttachments = useCallback(() => {
    setOpen((o) => ({ ...o, attachments: true }));
    requestAnimationFrame(() => {
      const el = bodyRef.current?.querySelector<HTMLElement>('[data-panel-section="Lampiran"]');
      if (!el) return;
      el.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      el.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    });
  }, []);

  // The linked section is brought into view once comments and activity are in (before that it is near-empty).
  useEffect(() => {
    if (!linked || !seed.seeded) return;
    const frame = requestAnimationFrame(() => {
      const title = linked === "comments" ? "Komentar" : "Aktivitas";
      bodyRef.current?.querySelector(`[data-panel-section="${title}"]`)?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [linked, seed.seeded]);

  // Arsipkan (spec §5.3): offered on a writable task that is not an intake request; disabled with the reason.
  // The panel's onArchive changes every render; the menu gets one stable callback that calls the latest.
  const onArchiveRef = useRef(onArchive);
  useEffect(() => {
    onArchiveRef.current = onArchive;
  });
  const archiveNow = useCallback(() => onArchiveRef.current(), []);
  const archiveOffer = useMemo(() => {
    if (!fase2 || readOnly || inIntake(item)) return undefined;
    const cats = new Map(statuses.map((st) => [st.id, st.category]));
    // Only this task's sub-tasks are looked at (already computed for the section).
    return { reason: archiveBlockReason(item, cats.get(item.status_id), subtasks, (id) => cats.get(id)), onArchive: archiveNow };
  }, [fase2, readOnly, item, statuses, subtasks, archiveNow]);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 4_000);
    return () => clearTimeout(t);
  }, [copied]);
  const copyLink = () => void copyTaskLink(projectRef.key, item.key).then(setCopied);

  // "Bagikan": the public link. The dialog's answer is newer than a looked-up (archived) copy, which no event
  // refreshes; a live item's own flag wins again as soon as it changes.
  const [sharing, setSharing] = useState(false);
  const [shared, setShared] = useState<{ version: number; on: boolean } | null>(null);
  const isPublic = shared && shared.version >= item.version ? shared.on : item.is_public === true;
  const shareButton = useRef<HTMLButtonElement>(null);

  const commentsUnavailable = seed.seeded ? null : sysMsg === "offline" ? OFFLINE_COMMENTS : seed.failed ? FAILED_COMMENTS : null;

  return (
    <>
    {/* Outside the body below: React events of a portal reach its ancestors, and a file pasted or dropped on
        this dialog must not become an attachment of the task (and so public). */}
    {sharing && (
      <TaskShareDialog
        item={item}
        sync={sync}
        canManage={me.role === "admin" || item.created_by === me.id}
        archived={projectArchived}
        onChange={(on) => setShared({ version: item.version, on })}
        onClose={() => setSharing(false)}
        returnFocus={() => shareButton.current?.focus()}
      />
    )}
    {/* Phone: the system bar covers the bottom of this full-screen sheet; keep the last rows scrollable past it.
        (The body is left at its old indentation on purpose: a small diff.) */}
    <div
      ref={bodyRef}
      className={cn(
        "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))] md:p-6",
        // The close button sits over the top-right corner: in the split view the action bar on top keeps clear of it,
        // so the fields use the full width; otherwise (the sheet, or no bar) the body keeps clear of it.
        !(intakeBar?.placement === "top" && intakeBar.node) && "md:pr-14",
      )}
      aria-busy={resyncing || undefined}
      {...paste.panelProps}
    >
      {paste.dragging && (
        // Over the whole sheet (the dialog is the positioned box); the drop itself lands on whatever is below.
        <div data-attach-overlay className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-card border-2 border-dashed border-accent bg-surface/80 backdrop-blur-[1px]">
          <p className="inline-flex items-center gap-2 rounded-card bg-surface px-4 py-3 text-base font-semibold text-text shadow-card">
            <UploadIcon aria-hidden className="size-5 text-accent-text" />
            Lepas untuk melampirkan
          </p>
        </div>
      )}
      {intakeBar?.placement === "top" && intakeBar.node}
      <header className="flex flex-col gap-2">
        {/* Phones: only this row keeps clear of the sheet's close button (absolute, top right); the title gets the full width. */}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted max-md:pr-11">
          <h2 tabIndex={-1} data-panel-heading className="font-semibold outline-none">
            {item.key}
          </h2>
          {/* --- T31 */}
          {request ? (
            <Chip tone={item.intake_state === "pending" ? "accent" : "neutral"} data-intake-chip>
              {intakeChip(item)}
            </Chip>
          ) : (
            status && <Chip>{status.name}</Chip>
          )}
          {blocked && <BlockedChip />}
          {isPublic && (
            <Chip tone="accent" data-task-public="" title="Siapa pun yang punya tautan bisa membaca">
              <Globe aria-hidden className="size-3" />
              Publik
            </Chip>
          )}
          <div className="ml-auto flex items-center gap-1">
            {!request && (
              <Button ref={shareButton} variant="secondary" disabled={resyncing} onClick={() => setSharing(true)} className="text-sm">
                Bagikan
              </Button>
            )}
            <ItemActionsMenu
              itemKey={item.key}
              disabled={resyncing}
              onDelete={readOnly ? undefined : onDelete}
              onMakeSubtask={fase2 && !readOnly && !request ? () => setMakingSubtask(true) : undefined}
              onCopyLink={copyLink}
              archive={archiveOffer}
            />
          </div>
        </div>
        {/* Under the key row: that row keeps clear of the phone sheet's close button, the banner gets the full width. */}
        {readOnly && <ArchivedBanner itemId={item.id} archivedAt={item.archived_at} projectArchived={projectArchived} />}
        <TitleField item={item} save={patch.save} error={patch.errors.title} disabled={resyncing} readOnly={readOnly} />
        {fase2 && item.parent_id && (
          <ParentRow
            item={item}
            parent={parent}
            project={projectRef}
            hrefFor={hrefFor}
            onOpen={onOpen}
            save={patch.save}
            error={patch.errors.parent}
            disabled={locked}
            readOnly={readOnly}
          />
        )}
        {copied && (
          <p role="status" className="text-sm font-semibold text-muted">
            {copied}
          </p>
        )}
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
        <SysFailingRow />
      </header>

      <Fields
        item={item}
        members={members}
        labels={labels}
        current={current}
        save={patch.save}
        errors={patch.errors}
        disabled={resyncing}
        fase2={fase2}
        // --- T31: an intake request joins no cycle or module before it is accepted (spec §5.5).
        cycles={request ? undefined : project.cycles}
        modules={request ? undefined : project.modules}
        readOnly={readOnly}
      />
      {item.type === "bug" && <BugFields item={item} save={patch.save} error={patch.errors.bug} disabled={resyncing} readOnly={readOnly} />}
      <DescriptionEditor
        item={item}
        userId={me.id}
        description={description}
        members={members}
        sync={sync}
        remoteName={remoteName}
        disabled={resyncing}
        onDirtyChange={onDescriptionDirty}
        readOnly={readOnly}
      />

      {fase2 && !item.parent_id && !request && (
        <SubtasksSection
          subtasks={subtasks}
          statuses={statuses}
          members={members}
          memberMap={memberMap}
          cycles={project.cycles}
          open={open.subtasks}
          onToggle={() => {
            setAddingSub(false); // folding an empty section that was adding brings back the "+ Tambah" row
            toggle("subtasks");
          }}
          adding={addingSub}
          onAdd={() => {
            setAddingSub(true);
            setOpen((o) => ({ ...o, subtasks: true }));
          }}
          onCreate={createSubtask}
          hrefFor={hrefFor}
          onOpen={onOpen}
          disabled={locked}
          readOnly={readOnly}
        />
      )}

      {fase2 && !request && (
        <RelationsSection
          item={item}
          project={projectRef}
          items={project.items}
          relations={project.relations}
          statuses={statuses}
          sync={sync}
          open={open.relations}
          onToggle={() => toggle("relations")}
          writable={relationsWritable(item, projectArchived)}
          disabled={resyncing}
          hrefFor={hrefFor}
          onOpen={onOpen}
        />
      )}

      {fase2 && (
        <AttachmentsSection
          key={item.id}
          item={item}
          members={members}
          sync={sync}
          open={open.attachments}
          onToggle={() => toggle("attachments")}
          onReveal={revealAttachments}
          writable={!readOnly}
          disabled={resyncing}
          dragging={paste.dragging}
        />
      )}

      <PanelSection title="Pemohon" open={open.requester} onToggle={() => toggle("requester")}>
        <RequesterSection
          item={item}
          sync={sync}
          save={patch.save}
          error={patch.errors.requester}
          clearError={patch.clearError}
          disabled={resyncing}
          onDirtyChange={onRequesterDirty}
          bare
          readOnly={readOnly}
        />
      </PanelSection>

      <PanelSection title="Komentar" count={comments.length || null} open={open.comments} onToggle={() => toggle("comments")}>
        <Comments
          item={item}
          members={members}
          sync={sync}
          comments={comments}
          loading={!seed.seeded}
          unavailable={commentsUnavailable}
          disabled={resyncing}
          onDirtyChange={onCommentDirty}
          bare
          readOnly={readOnly}
        />
      </PanelSection>

      {/* Comments and activity come from one request: its failure (with the retry) stays in view, folded or not. */}
      {seed.failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control bg-danger-bg px-3 py-2 text-sm text-danger">
          <span className="font-semibold">{seed.failed}</span>
          <Button variant="secondary" onClick={seed.retry}>
            Coba lagi
          </Button>
        </div>
      ) : (
        <PanelSection title="Aktivitas" open={open.activity} onToggle={() => toggle("activity")} keepMounted={false}>
          <Activity rows={activity} ctx={ctx} loading={!seed.seeded} unavailable={!seed.seeded && sysMsg === "offline" ? OFFLINE_ACTIVITY : null} bare />
        </PanelSection>
      )}

      <AttachNotice notice={paste.notice} onView={viewAttachments} onDismiss={paste.dismiss} />
      {intakeBar?.placement === "bottom" && intakeBar.node}

      {fase2 && (
        <MakeSubtaskDialog
          open={makingSubtask}
          onOpenChange={setMakingSubtask}
          item={item}
          project={projectRef}
          items={project.items}
          save={patch.save}
          error={patch.errors.parent}
          clearError={() => patch.clearError("parent")}
        />
      )}
    </div>
    </>
  );
}
