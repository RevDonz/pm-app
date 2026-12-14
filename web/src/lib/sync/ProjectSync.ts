// ProjectSync: the convergent client copy of one project's board, fed by the
// project's WebSocket event stream (api/internal/realtime/protocol.go).
//
// Pure: no React, no network. The socket layer drives it:
//   subscribe(since:null) → onSubscribed(seq) → fetch snapshot → setSnapshot(s)
// Events that arrive before the snapshot are buffered; setSnapshot applies the
// buffered ones with seq > snapshot.seq. After that, events apply in seq order:
// seq <= lastSeq is a replay (ignored), seq > lastSeq+1 is a gap (needsReload).
// Item and comment events are also version-guarded, and deletes leave a
// tombstone so an older event can never resurrect the entity.
//
// Optimistic updates are kept as an ordered list of patches over the server
// state ("base"); the visible state is base with the pending patches replayed
// on top. rollback(cmid) drops one patch and replays the rest, so it restores
// exactly what the user would see without that mutation, even when patches are
// stacked or a remote event changed base in between. An event carrying a
// pending client_mutation_id confirms that patch: the server DTO becomes base
// and the patch is dropped, never applied twice. An echo that cannot be applied
// (gap, reload pending) confirms its patch when the reload's snapshot lands,
// since that snapshot is newer than the echo. confirm(cmid, dto) writes the
// HTTP response into base, so success never depends on the echo at all.
//
// Contract for the UI (see useProject): while `resyncing` the board shows the
// last good state but must look stale (dimmed) and refuse mutations; status
// "error" means reloading keeps failing (retried in the background).
//
// Protocol 3 (Fase 2, spec §5.0.5): items leave and re-enter the board. The
// server routes every item change by "on the board or not": archiving sends
// item.deleted {"reason":"archived"}, restoring and accepting an intake
// request send item.created, and changes to requests that are not on the
// board are intake.*. Item versions rise on every move, so one tombstone map
// (deletedItems: the version at which an id left this store) guards both the
// board and the intake map, and the next item.created (a higher version)
// passes it. Relations touching an id are dropped only when the item is
// deleted for good (reason "deleted", intake.deleted), never on archive.
// Optional Fase 2 item keys are absent when empty (ruling F3), so items are
// always replaced whole, never merged.
//
// Protocol 4 (Fase 3, spec §5.0.3): pages, metadata only (a page's content
// lives in the collab server, never here). page.* events are version-checked
// and tombstoned like items (P30: deleting and restoring raise the version
// too). Content saves raise a page's version without an event except once a
// minute, so versions may skip: only their order counts, and content_rev here
// can lag. An older api sends no pages: fase3 is false.

import type { Activity, Comment, Cycle, Item, Label, Member, Module, PageMeta, Project, Relation, SavedView, Snapshot, Status } from "@/lib/types";

/** The "event" field of a server {"type":"event"} frame. */
export interface SyncEvent {
  seq: number;
  type: string;
  entity_id: string | null;
  version: number | null;
  client_mutation_id: string | null;
  actor_user_id: string | null;
  payload: unknown;
}

export type SyncStatus = "loading" | "ready" | "forbidden" | "error";

export interface SyncState {
  status: SyncStatus;
  /** A reload is in flight: the state shown is the last good one, not live. */
  resyncing: boolean;
  project: Project | null;
  statuses: Status[];
  labels: Label[];
  members: Member[];
  items: Map<string, Item>;
  /** Comments seeded by seedItemDetail or seen through events, by comment id. Cleared by a reload. */
  comments: Map<string, Comment>;
  /** Activity by item id (it can precede item.created). Cleared by a reload. */
  activity: Map<string, Activity[]>;
  /** Intake requests (intake_state pending/snoozed), off the board. */
  intake: Map<string, Item>;
  /** Relations between items that are not deleted (either end may be archived or in intake). */
  relations: Map<string, Relation>;
  cycles: Map<string, Cycle>;
  modules: Map<string, Module>;
  /** Shared views only; personal views live behind REST (["views", projectId, meId, "personal"]). */
  views: Map<string, SavedView>;
  /** The api speaks protocol 3 or later (snapshot.protocol): Fase 2 UI may show. False against a 1.1 api (rollback). */
  fase2: boolean;
  /**
   * Live pages, metadata only, in no particular order (sort by sort_key, then
   * id). The same Map object until a page changes, and unchanged pages keep
   * their object, so it is safe as a memo dependency.
   */
  pages: Map<string, PageMeta>;
  /** The api speaks protocol 4 or later: the Halaman UI may show. False against a Fase 2 api (rollback). */
  fase3: boolean;
}

/** item.deleted reasons (events.ReasonArchived / events.ReasonDeleted in the api). */
export const REASON_ARCHIVED = "archived";
export const REASON_DELETED = "deleted";

/** The reason of an item.deleted payload; an event without one (written before Fase 2) means deleted. */
export function deletedReason(payload: unknown): "archived" | "deleted" {
  const r = payload !== null && typeof payload === "object" ? (payload as { reason?: unknown }).reason : undefined;
  return r === REASON_ARCHIVED ? REASON_ARCHIVED : REASON_DELETED;
}

/** Whether an intake DTO belongs in the intake map (declined and accepted ones do not). */
function inIntakeList(it: Item): boolean {
  return it.intake_state === "pending" || it.intake_state === "snoozed";
}

/**
 * The server's answer to a successful mutation, for confirm(). `removed`: an
 * action that took an item off this store's lists and answered {id, version}
 * (archive, intake decline); never a DTO, which would put it back on the board.
 * `removedPage`: a page deleted with its sub-pages (a 204 without a version);
 * `version` is pageVersion(id) just before the request.
 */
export type ConfirmedDTO = { item: Item } | { comment: Comment } | { page: PageMeta } | { removed: { id: string; version: number } } | { removedPage: { id: string; version: number } };

/** A pure state transformer. Must not mutate entities it did not create. */
export type Patch = (st: SyncState) => SyncState;

export interface SyncClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * How long a patch whose HTTP request succeeded (confirm) is kept while its
 * echo is outstanding. Echoes normally arrive within milliseconds; this only
 * bounds a mutation that produced no event.
 */
export const ECHO_GRACE_MS = 5000;

const defaultClock: SyncClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * The store keeps item summaries only: a description doc that came along
 * (an event stored before the lean DTO, a full PATCH response, a 409 body) is
 * dropped. The panel loads the doc itself (useItemDescription).
 */
export function leanItem(it: Item): Item {
  if (!("description" in it)) return it;
  const { description: _drop, ...rest } = it as Item & { description?: unknown };
  void _drop;
  return rest;
}

/** Which list holds the item: the board (items) or the intake requests. */
function placeOf(st: SyncState, id: string): "items" | "intake" | null {
  if (st.items.has(id)) return "items";
  if (st.intake.has(id)) return "intake";
  return null;
}

/** Patch helper: shallow-merge fields into one item (board or intake request), if it exists. */
export function patchItem(id: string, fields: Partial<Item>): Patch {
  return (st) => {
    const place = placeOf(st, id);
    if (!place) return st;
    const m = new Map(st[place]);
    m.set(id, { ...m.get(id)!, ...fields });
    return { ...st, [place]: m };
  };
}

/** Patch helper: hides an item or intake request (optimistic delete, archive, accept, decline). */
export function removeItem(id: string): Patch {
  return (st) => {
    const place = placeOf(st, id);
    if (!place) return st;
    const m = new Map(st[place]);
    m.delete(id);
    return { ...st, [place]: m };
  };
}

/** Patch helper: shows a (temporary) comment. The real one replaces it when the response or echo confirms the mutation. */
export function addComment(c: Comment): Patch {
  return (st) => ({ ...st, comments: new Map(st.comments).set(c.id, c) });
}

/** Patch helper: hides a comment (optimistic delete). */
export function removeComment(id: string): Patch {
  return (st) => {
    if (!st.comments.has(id)) return st;
    const comments = new Map(st.comments);
    comments.delete(id);
    return { ...st, comments };
  };
}

/** Patch helper: shallow-merge fields into one page, if it exists. */
export function patchPage(id: string, fields: Partial<PageMeta>): Patch {
  return (st) => {
    const p = st.pages.get(id);
    return p ? { ...st, pages: new Map(st.pages).set(id, { ...p, ...fields }) } : st;
  };
}

/** Patch helper: hides a page and its sub-pages (optimistic delete: the server deletes them together). */
export function removePage(id: string): Patch {
  return (st) => ({ ...st, pages: new Map([...st.pages].filter(([pid, p]) => pid !== id && p.parent_id !== id)) });
}

interface Pending {
  cmid: string;
  patch: Patch;
  graceTimer: unknown;
}

type Base = Omit<SyncState, "status" | "resyncing">;

function emptyBase(): Base {
  return {
    project: null,
    statuses: [],
    labels: [],
    members: [],
    items: new Map(),
    comments: new Map(),
    activity: new Map(),
    intake: new Map(),
    relations: new Map(),
    cycles: new Map(),
    modules: new Map(),
    views: new Map(),
    fase2: false,
    pages: new Map(),
    fase3: false,
  };
}

function byId<T extends { id: string }>(list: T[] | undefined): Map<string, T> {
  return new Map((list ?? []).map((x) => [x.id, x]));
}

/** Upserts a versioned entity (cycle, module, view); an older or equal version is a no-op. */
function putVersioned<T extends { id: string; version: number }>(m: Map<string, T>, x: T): boolean {
  if ((m.get(x.id)?.version ?? 0) >= x.version) return false;
  m.set(x.id, x);
  return true;
}

/** Tombstone of an entity that a snapshot no longer had: the version at which it left is unknown, so it is above every version. */
const GONE = Number.MAX_SAFE_INTEGER;

/**
 * An event after the snapshot puts the entity on a list (again): its GONE
 * tombstone ends. A tombstone with a real version stays and is compared.
 */
function returned(tombstones: Map<string, number>, id: string): void {
  if (tombstones.get(id) === GONE) tombstones.delete(id);
}

/** A page without the "fields" list that page.updated adds to the metadata. */
function pageMeta(p: PageMeta & { fields?: string[] }): PageMeta {
  const { fields: _drop, ...meta } = p;
  void _drop;
  return meta;
}

/** Equal metadata: every value of a PageMeta is a primitive. */
function samePage(a: PageMeta, b: PageMeta): boolean {
  if (a === b) return true;
  const keys = Object.keys(a) as (keyof PageMeta)[];
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/** `next` as a Map that is safe to publish: `prev` itself when nothing changed, else a copy that keeps the objects of unchanged pages. */
function publishPages(prev: Map<string, PageMeta>, next: Map<string, PageMeta>): Map<string, PageMeta> {
  let changed = prev.size !== next.size;
  const out = new Map<string, PageMeta>();
  for (const [id, p] of next) {
    const old = prev.get(id);
    const same = old !== undefined && samePage(old, p);
    if (!same) changed = true;
    out.set(id, same ? old : p);
  }
  return changed ? out : prev;
}

export class ProjectSync {
  readonly projectId: string;
  readonly myUserId: string;

  private clock: SyncClock;
  private base: Base = emptyBase();
  private _status: SyncStatus = "loading";
  private _needsReload = false;
  private hasSnapshot = false;
  private everReady = false;
  /** cmid -> seq of its echo, for echoes that arrived but could not be applied; a snapshot at or after that seq confirms them. */
  private echoedBeforeSnapshot = new Map<string, number>();
  private _lastSeq = 0;
  private subscribedSeq: number | null = null;
  private buffer: SyncEvent[] = [];
  private pending: Pending[] = [];
  // Highest version at which an entity was deleted (items and pages: GONE for
  // those a reload found missing). Kept across reloads so a late HTTP response
  // cannot bring a deleted item back.
  private deletedItems = new Map<string, number>();
  private deletedComments = new Map<string, number>();
  /** Like deletedItems, for pages. */
  private deletedPages = new Map<string, number>();
  /** The protocol of the api that sent the snapshot in place. */
  private protocol: number | undefined;
  /** state.pages as last published (see publishPages). */
  private publishedPages = new Map<string, PageMeta>();
  private listeners = new Set<() => void>();
  private remoteListeners = new Set<(e: SyncEvent) => void>();
  private appliedListeners = new Set<(e: SyncEvent | null) => void>();
  private state: SyncState;
  private flushing = false;

  constructor(projectId: string, myUserId: string, clock: SyncClock = defaultClock) {
    this.projectId = projectId;
    this.myUserId = myUserId;
    this.clock = clock;
    this.state = this.compute();
  }

  get status(): SyncStatus {
    return this._status;
  }

  /** True when the stream can no longer be trusted: reload the snapshot. */
  get needsReload(): boolean {
    return this._needsReload;
  }

  /** Highest seq applied (or covered by the snapshot). Resume with since=lastSeq. */
  get lastSeq(): number {
    return this._lastSeq;
  }

  /** Whether a snapshot is in place, i.e. a resume can use since=lastSeq. */
  get ready(): boolean {
    return this.hasSnapshot;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  getState = (): SyncState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Called for each applied item/comment/page event made by someone else. */
  onRemoteChange(listener: (e: SyncEvent) => void): () => void {
    this.remoteListeners.add(listener);
    return () => {
      this.remoteListeners.delete(listener);
    };
  }

  /**
   * Called for every event applied in order (anyone's, any type), and with
   * null when a snapshot replaced the state. For caches kept beside the store
   * (the lookup cache) that must go stale when the server's copy changes.
   */
  onApplied(listener: (e: SyncEvent | null) => void): () => void {
    this.appliedListeners.add(listener);
    return () => {
      this.appliedListeners.delete(listener);
    };
  }

  /** `protocol`: what the subscribed frame reports (undefined: an api that sends none). */
  onSubscribed(seq: number, protocol?: number): void {
    if (this._status === "forbidden") return;
    if (!this.hasSnapshot) {
      this.subscribedSeq = seq;
      return;
    }
    // A resume (since=lastSeq) replays the backlog before "subscribed", so
    // both must agree; anything else means events were missed.
    if (seq !== this._lastSeq) this.markNeedsReload();
    // The api was deployed or rolled back while this tab was open: what the
    // snapshot holds (pages, fase3) follows the protocol, so take a new one.
    if (protocol !== undefined && protocol !== this.protocol) this.markNeedsReload();
  }

  onEvent(e: SyncEvent): void {
    if (this._status === "forbidden") return;
    if (!this.hasSnapshot) {
      this.buffer.push(e);
      return;
    }
    if (this.applyLive(e)) this.publish();
  }

  setSnapshot(s: Snapshot): void {
    if (this._status === "forbidden") return;
    // Ruling R22: the layout perf gates count from here to pm:layout-ready:{layout}. Only the last one is kept.
    performance.clearMarks("pm:snapshot");
    performance.mark("pm:snapshot");
    // Items we knew that the snapshot no longer has left meanwhile, at a version
    // we do not know: no HTTP response may bring one back (GONE). Or the item is
    // newer than the snapshot (our own create, whose response came first). Both
    // are settled by the event that puts it on a list, see returned().
    // Known residual gap: an item created and deleted elsewhere before this
    // snapshot, which this client never held, leaves no tombstone, so a late
    // create response can add it back until the next reload.
    // The same for intake requests (declined, deleted, or accepted and then
    // archived meanwhile).
    const intake = s.intake ?? [];
    const inSnapshot = new Set([...s.items, ...intake].map((it) => it.id));
    for (const id of [...this.base.items.keys(), ...this.base.intake.keys()]) {
      if (!inSnapshot.has(id)) this.deletedItems.set(id, GONE);
    }
    // The snapshot is the truth for the items it holds: an item it has is not
    // deleted, even at a version below its tombstone (after a DB restore from
    // backup). Keeping the tombstone would drop its next real updates.
    for (const id of inSnapshot) this.deletedItems.delete(id);
    // Pages likewise. An api without pages (rolled back to Fase 2) deleted none of them.
    if (s.pages) {
      const live = new Set(s.pages.map((p) => p.id));
      for (const id of this.base.pages.keys()) {
        if (!live.has(id)) this.deletedPages.set(id, GONE);
      }
      for (const id of live) this.deletedPages.delete(id);
    }
    this.protocol = s.protocol;
    this.base = {
      project: s.project,
      statuses: s.statuses,
      labels: s.labels,
      members: s.members,
      items: new Map(s.items.map((it) => [it.id, leanItem(it)])),
      // A reload is a full reset: comments and activity may have changed
      // unseen. Open detail panels re-seed them (seedItemDetail).
      comments: new Map(),
      activity: new Map(),
      // Absent from a 1.1 api (rollback): empty, and fase2 false hides the Fase 2 UI.
      intake: new Map(intake.map((it) => [it.id, leanItem(it)])),
      relations: byId(s.relations),
      cycles: byId(s.cycles),
      modules: byId(s.modules),
      views: byId(s.views),
      fase2: (s.protocol ?? 0) >= 3,
      pages: byId(s.pages),
      fase3: (s.protocol ?? 0) >= 4,
    };
    // Comments are not in the snapshot and were just dropped: their tombstones
    // go too, so re-seeded comments (seedItemDetail) are taken as they are.
    this.deletedComments.clear();
    this._lastSeq = s.seq;
    this.hasSnapshot = true;
    this.everReady = true;
    this._status = "ready";
    this._needsReload = false;
    if (this.subscribedSeq !== null && s.seq < this.subscribedSeq) {
      // Events between the snapshot and the subscription start were never delivered.
      this._needsReload = true;
    }
    this.subscribedSeq = null;
    for (const l of this.appliedListeners) l(null);
    // The snapshot confirms the echoes it covers (echo seq <= snapshot seq); a
    // later echo stays recorded until a snapshot reaches it.
    for (const [cmid, seq] of [...this.echoedBeforeSnapshot]) {
      if (s.seq >= seq) {
        this.echoedBeforeSnapshot.delete(cmid);
        this.removePending(cmid);
      }
    }

    const buffered = this.buffer;
    this.buffer = [];
    this.flushing = true;
    try {
      for (const e of buffered) {
        if (e.seq <= this._lastSeq) {
          if (e.client_mutation_id) this.removePending(e.client_mutation_id); // already in the snapshot
          continue;
        }
        this.applyLive(e);
      }
    } finally {
      this.flushing = false;
    }
    this.publish();
  }

  /** Back to buffering for a reload; the last good state stays visible (resyncing) meanwhile. */
  beginResync(): void {
    if (this._status === "forbidden") return;
    // Echoes in the discarded buffer still confirm their patches at the next snapshot.
    for (const e of this.buffer) this.deferEcho(e);
    this.hasSnapshot = false;
    this._needsReload = false;
    this.subscribedSeq = null;
    this.buffer = [];
    this.publish();
  }

  /** Reloading keeps failing (the socket layer retries in the background). */
  markError(): void {
    if (this._status === "forbidden" || this.hasSnapshot) return;
    this._status = "error";
    this.publish();
  }

  /**
   * Merges what GET /api/items/{id} returned for an open detail panel.
   * Version-guarded like events, so a fetch that raced newer events (or a
   * delete) cannot roll them back.
   */
  seedItemDetail(itemId: string, detail: { comments?: Comment[]; activity?: Activity[] }): void {
    const b = this.base;
    for (const c of detail.comments ?? []) this.putComment(c);
    if (detail.activity) {
      const have = b.activity.get(itemId) ?? [];
      const ids = new Set(detail.activity.map((a) => a.id));
      b.activity.set(itemId, [...detail.activity, ...have.filter((a) => !ids.has(a.id))]);
    }
    this.publish();
  }

  markForbidden(): void {
    this._status = "forbidden";
    this.buffer = [];
    this.publish();
  }

  /** The version of the page as the server last sent it, whatever the pending patches show; 0 when not held. */
  pageVersion(id: string): number {
    return this.base.pages.get(id)?.version ?? 0;
  }

  applyOptimistic(cmid: string, patch: Patch): void {
    this.pending.push({ cmid, patch, graceTimer: null });
    this.publish();
  }

  /**
   * The mutation succeeded. With the response DTO, it becomes base (version-
   * guarded) and the patch is dropped at once. Without one (e.g. a 204 delete),
   * the patch stays until the echo replaces it, bounded by ECHO_GRACE_MS.
   */
  confirm(cmid: string, dto?: ConfirmedDTO): void {
    // Newer than when the delete was sent: restored since (its echo dropped the patch), or saved just before the
    // delete (the patch waits for the echo). Either way the events decide.
    if (dto && "removedPage" in dto && this.pageVersion(dto.removedPage.id) > dto.removedPage.version) dto = undefined;
    if (dto) {
      if ("item" in dto) this.putByPlace(dto.item);
      else if ("removed" in dto) this.dropItem(dto.removed.id, dto.removed.version);
      else if ("page" in dto) this.putPage(dto.page);
      else if ("removedPage" in dto) this.dropDeletedPage(dto.removedPage.id);
      else this.putComment(dto.comment);
      if (!this.removePending(cmid)) this.publish();
      return;
    }
    const p = this.pending.find((x) => x.cmid === cmid);
    if (!p || p.graceTimer !== null) return;
    p.graceTimer = this.clock.setTimeout(() => {
      p.graceTimer = null;
      this.removePending(cmid);
    }, ECHO_GRACE_MS);
  }

  /** The mutation failed: undo its patch only. */
  rollback(cmid: string): void {
    this.removePending(cmid);
  }

  // --- internals --------------------------------------------------------------

  /** Drops a pending patch and publishes. Returns whether there was one. */
  private removePending(cmid: string): boolean {
    const i = this.pending.findIndex((x) => x.cmid === cmid);
    if (i < 0) return false;
    const [p] = this.pending.splice(i, 1);
    if (p.graceTimer !== null) this.clock.clearTimeout(p.graceTimer);
    this.publish();
    return true;
  }

  /** Records an echo that cannot be applied now; the next snapshot confirms it. */
  private deferEcho(e: SyncEvent): void {
    const cmid = e.client_mutation_id;
    if (cmid && this.pending.some((x) => x.cmid === cmid)) {
      this.echoedBeforeSnapshot.set(cmid, Math.max(e.seq, this.echoedBeforeSnapshot.get(cmid) ?? 0));
    }
  }

  /** The highest version this store knows for an item id: on the board, in intake, or when it left. */
  private knownItemVersion(id: string): number {
    const b = this.base;
    return Math.max(b.items.get(id)?.version ?? 0, b.intake.get(id)?.version ?? 0, this.deletedItems.get(id) ?? 0);
  }

  /** A board item (item.created/updated, a response DTO). Taking a request off the intake list when it is accepted. */
  private putItem(it: Item): boolean {
    if (it.version <= this.knownItemVersion(it.id)) return false;
    this.base.intake.delete(it.id);
    this.base.items.set(it.id, leanItem(it));
    return true;
  }

  /**
   * A DTO from an HTTP response (confirm): it may describe an item that is not
   * on the board (an intake request, an archived item), so it is routed by its
   * own place, like the events: archived → off both lists; an intake state
   * other than accepted → the intake list (declined leaves it); else the board.
   */
  private putByPlace(it: Item): boolean {
    if (it.archived_at) return this.dropItem(it.id, it.version);
    if (it.intake_state && it.intake_state !== "accepted") return this.putIntake(it);
    return this.putItem(it);
  }

  /** An intake request (intake.created/updated). One that left the list (declined) is remembered like a deleted one. */
  private putIntake(it: Item): boolean {
    if (it.version <= this.knownItemVersion(it.id)) return false;
    this.base.items.delete(it.id);
    if (inIntakeList(it)) this.base.intake.set(it.id, leanItem(it));
    else this.dropItem(it.id, it.version);
    return true;
  }

  /**
   * An item left the board or the intake list at `version` (archived,
   * declined, deleted). Ignored if this store already holds a newer copy
   * (an archive response arriving after the restore's echo).
   */
  private dropItem(id: string, version: number): boolean {
    const b = this.base;
    const held = Math.max(b.items.get(id)?.version ?? 0, b.intake.get(id)?.version ?? 0);
    if (held > version) return false;
    const had = b.items.delete(id) || b.intake.delete(id);
    const floor = this.deletedItems.get(id) ?? 0;
    if (version > floor) this.deletedItems.set(id, version);
    return had || version > floor;
  }

  /** Drops every relation touching the id (the item was deleted for good). */
  private dropRelationsOf(id: string): boolean {
    let changed = false;
    for (const [rid, r] of this.base.relations) {
      if (r.from_item_id === id || r.to_item_id === id) {
        this.base.relations.delete(rid);
        changed = true;
      }
    }
    return changed;
  }

  /** Sets an item's attachment_count (board or intake). Not a new item version: attachments do not bump it. */
  private setAttachmentCount(itemId: string, count: number): boolean {
    for (const m of [this.base.items, this.base.intake]) {
      const it = m.get(itemId);
      if (it) {
        m.set(itemId, { ...it, attachment_count: count });
        return true;
      }
    }
    return false;
  }

  /**
   * Our own delete was answered. It made a version of its own, so the tombstone
   * sits one above what we held: an older answer stays out, a restore passes.
   * Its sub-pages go without one, as for page.deleted: one that was moved out
   * just before shows again with the event of that move.
   */
  private dropDeletedPage(id: string): void {
    const held = this.base.pages.get(id);
    if (!held) return; // its echo came first
    this.base.pages.delete(id);
    for (const [pid, p] of this.base.pages) if (p.parent_id === id) this.base.pages.delete(pid);
    this.deletedPages.set(id, Math.max(held.version + 1, this.deletedPages.get(id) ?? 0));
  }

  private putPage(p: PageMeta): boolean {
    const local = this.base.pages.get(p.id)?.version ?? 0;
    if (p.version <= Math.max(local, this.deletedPages.get(p.id) ?? 0)) return false;
    this.base.pages.set(p.id, pageMeta(p));
    return true;
  }

  private putComment(c: Comment): boolean {
    const local = this.base.comments.get(c.id)?.version ?? 0;
    if (c.version <= Math.max(local, this.deletedComments.get(c.id) ?? 0)) return false;
    this.base.comments.set(c.id, c);
    return true;
  }

  private markNeedsReload(): void {
    if (this._needsReload) return;
    this._needsReload = true;
    this.publish();
  }

  /** Applies one in-order event to base. Returns whether anything changed. */
  private applyLive(e: SyncEvent): boolean {
    if (e.seq <= this._lastSeq) {
      // Replay: its state is already in base, but a patch still pending for its
      // cmid (e.g. an optimistic create) would otherwise show next to the real item.
      if (e.client_mutation_id) this.removePending(e.client_mutation_id);
      return false;
    }
    if (this._needsReload) {
      this.deferEcho(e); // the reload covers it
      return false;
    }
    if (e.seq !== this._lastSeq + 1) {
      this._needsReload = true;
      this.deferEcho(e);
      return true;
    }
    this._lastSeq = e.seq;
    if (e.client_mutation_id) this.removePending(e.client_mutation_id);
    const applied = this.applyToBase(e);
    for (const l of this.appliedListeners) l(e);
    if (applied && !this.flushing && e.actor_user_id !== this.myUserId && /^(item|comment|page)\./.test(e.type)) {
      for (const l of this.remoteListeners) l(e);
    }
    // Even a dropped event may have confirmed a pending patch; publish anyway.
    return true;
  }

  private applyToBase(e: SyncEvent): boolean {
    const b = this.base;
    switch (e.type) {
      case "item.created": // new, unarchived, or an accepted request
        returned(this.deletedItems, (e.payload as Item).id);
        return this.putItem(e.payload as Item);
      case "item.updated": // was on the board already: never brings an item back
        return this.putItem(e.payload as Item);
      case "item.deleted": {
        // Archived: off the board, relations stay (an archived task can still block or be linked).
        // Deleted (or no reason: an event from before Fase 2): relations touching it go too.
        const id = (e.payload as { id: string }).id;
        const v = e.version ?? 0;
        const held = b.items.get(id) ?? b.intake.get(id);
        if (held && v <= held.version) return false;
        b.items.delete(id);
        b.intake.delete(id);
        this.deletedItems.set(id, Math.max(v, this.deletedItems.get(id) ?? 0));
        if (deletedReason(e.payload) === REASON_DELETED) this.dropRelationsOf(id);
        return true;
      }
      case "intake.created":
      case "intake.updated": // also a declined request (on no list) that is reopened
        returned(this.deletedItems, (e.payload as Item).id);
        return this.putIntake(e.payload as Item);
      case "intake.deleted": {
        const id = (e.payload as { id: string }).id;
        const dropped = this.dropItem(id, e.version ?? 0);
        return this.dropRelationsOf(id) || dropped;
      }
      case "relation.created": {
        const r = e.payload as Relation;
        if (b.relations.has(r.id)) return false;
        b.relations.set(r.id, r);
        return true;
      }
      case "relation.deleted":
        return b.relations.delete((e.payload as { id: string }).id);
      case "attachment.created": {
        const p = e.payload as { attachment: { item_id: string }; attachment_count: number };
        return this.setAttachmentCount(p.attachment.item_id, p.attachment_count);
      }
      case "attachment.deleted": {
        const p = e.payload as { item_id: string; attachment_count: number };
        return this.setAttachmentCount(p.item_id, p.attachment_count);
      }
      case "status.updated":
        b.statuses = (e.payload as { statuses: Status[] }).statuses;
        return true;
      case "cycle.created":
      case "cycle.updated":
        return putVersioned(b.cycles, e.payload as Cycle);
      case "cycle.deleted":
        // Its items were detached first, each with its own item.updated (ruling F29).
        return b.cycles.delete((e.payload as { id: string }).id);
      case "module.created":
      case "module.updated":
        return putVersioned(b.modules, e.payload as Module);
      case "module.deleted": {
        const id = (e.payload as { id: string }).id;
        b.modules.delete(id);
        // Like label.deleted: memberships go without item version bumps (ruling F28).
        for (const m of [b.items, b.intake]) {
          for (const [iid, it] of m) {
            if (it.module_ids?.includes(id)) m.set(iid, { ...it, module_ids: it.module_ids.filter((x) => x !== id) });
          }
        }
        return true;
      }
      case "view.created":
      case "view.updated":
        return putVersioned(b.views, e.payload as SavedView);
      case "view.deleted":
        return b.views.delete((e.payload as { id: string }).id);
      case "page.created":
      case "page.restored":
        returned(this.deletedPages, (e.payload as PageMeta).id);
        return this.putPage(e.payload as PageMeta);
      case "page.updated":
        return this.putPage(e.payload as PageMeta);
      case "page.deleted": {
        // Its sub-pages go with it. Each has its own event right behind this one
        // (with the version for its tombstone); taking them out now keeps them
        // from showing at the top level in between.
        const id = (e.payload as { id: string }).id;
        const v = e.version ?? 0;
        const held = b.pages.get(id);
        if (held && v <= held.version) return false;
        b.pages.delete(id);
        for (const [pid, p] of b.pages) if (p.parent_id === id) b.pages.delete(pid);
        this.deletedPages.set(id, Math.max(v, this.deletedPages.get(id) ?? 0));
        return true;
      }
      case "comment.created":
      case "comment.updated":
        return this.putComment(e.payload as Comment);
      case "comment.deleted": {
        const id = (e.payload as { id: string }).id;
        const v = e.version ?? 0;
        const local = b.comments.get(id)?.version ?? 0;
        if (v <= local && b.comments.has(id)) return false;
        b.comments.delete(id);
        this.deletedComments.set(id, Math.max(v, this.deletedComments.get(id) ?? 0));
        return true;
      }
      case "activity.created": {
        const a = e.payload as Activity;
        const key = a.item_id ?? "";
        const list = b.activity.get(key) ?? [];
        if (list.some((x) => x.id === a.id)) return false;
        b.activity.set(key, [...list, a]);
        return true;
      }
      case "label.created":
      case "label.updated": {
        const l = e.payload as Label;
        const i = b.labels.findIndex((x) => x.id === l.id);
        b.labels = i < 0 ? [...b.labels, l] : b.labels.map((x) => (x.id === l.id ? l : x));
        return true;
      }
      case "label.deleted": {
        const id = (e.payload as { id: string }).id;
        b.labels = b.labels.filter((x) => x.id !== id);
        // The server drops the item_labels rows without bumping item versions.
        for (const m of [b.items, b.intake]) {
          for (const [iid, it] of m) {
            if (it.label_ids.includes(id)) m.set(iid, { ...it, label_ids: it.label_ids.filter((x) => x !== id) });
          }
        }
        return true;
      }
      case "project.updated": // carries archived_at and auto_archive_days since Fase 2
        b.project = e.payload as Project;
        return true;
      case "project.members_changed": // {member_ids}: the snapshot has the member details
      case "project.resync": // Trello import
        this._needsReload = true;
        return true;
      default:
        return false; // unknown type: seq still advances
    }
  }

  private compute(): SyncState {
    const b = this.base;
    let st: SyncState = {
      status: this._status,
      resyncing: this.everReady && !this.hasSnapshot && this._status !== "forbidden",
      project: b.project,
      statuses: b.statuses,
      labels: b.labels,
      members: b.members,
      // Copies: base maps are mutated in place by later events.
      items: new Map(b.items),
      comments: new Map(b.comments),
      activity: new Map(b.activity),
      intake: new Map(b.intake),
      relations: new Map(b.relations),
      cycles: new Map(b.cycles),
      modules: new Map(b.modules),
      views: new Map(b.views),
      fase2: b.fase2,
      pages: b.pages, // publishPages copies it below
      fase3: b.fase3,
    };
    for (const p of this.pending) st = p.patch(st);
    this.publishedPages = publishPages(this.publishedPages, st.pages);
    return { ...st, pages: this.publishedPages };
  }

  private publish(): void {
    this.state = this.compute();
    for (const l of this.listeners) l();
  }
}
