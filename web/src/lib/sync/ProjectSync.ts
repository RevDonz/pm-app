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
// and the patch is dropped, never applied twice.

import type { Activity, Comment, Item, Label, Member, Project, Snapshot, Status } from "@/lib/types";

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

export type SyncStatus = "loading" | "ready" | "forbidden";

export interface SyncState {
  status: SyncStatus;
  project: Project | null;
  statuses: Status[];
  labels: Label[];
  members: Member[];
  items: Map<string, Item>;
  /** Comments seen through events, by comment id. */
  comments: Map<string, Comment>;
  /** Activity seen through events, by item id (it can precede item.created). */
  activity: Map<string, Activity[]>;
}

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

/** Patch helper: shallow-merge fields into one item, if it exists. */
export function patchItem(id: string, fields: Partial<Item>): Patch {
  return (st) => {
    const cur = st.items.get(id);
    if (!cur) return st;
    const items = new Map(st.items);
    items.set(id, { ...cur, ...fields });
    return { ...st, items };
  };
}

interface Pending {
  cmid: string;
  patch: Patch;
  graceTimer: unknown;
}

type Base = Omit<SyncState, "status">;

function emptyBase(): Base {
  return {
    project: null,
    statuses: [],
    labels: [],
    members: [],
    items: new Map(),
    comments: new Map(),
    activity: new Map(),
  };
}

export class ProjectSync {
  readonly projectId: string;
  readonly myUserId: string;

  private clock: SyncClock;
  private base: Base = emptyBase();
  private _status: SyncStatus = "loading";
  private _needsReload = false;
  private hasSnapshot = false;
  private _lastSeq = 0;
  private subscribedSeq: number | null = null;
  private buffer: SyncEvent[] = [];
  private pending: Pending[] = [];
  // Highest version at which an entity was deleted.
  private deletedItems = new Map<string, number>();
  private deletedComments = new Map<string, number>();
  private listeners = new Set<() => void>();
  private remoteListeners = new Set<(e: SyncEvent) => void>();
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

  /** Called for each applied item/comment event made by someone else. */
  onRemoteChange(listener: (e: SyncEvent) => void): () => void {
    this.remoteListeners.add(listener);
    return () => {
      this.remoteListeners.delete(listener);
    };
  }

  onSubscribed(seq: number): void {
    if (this._status === "forbidden") return;
    if (!this.hasSnapshot) {
      this.subscribedSeq = seq;
      return;
    }
    // A resume (since=lastSeq) replays the backlog before "subscribed", so
    // both must agree; anything else means events were missed.
    if (seq !== this._lastSeq) this.markNeedsReload();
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
    this.base = {
      project: s.project,
      statuses: s.statuses,
      labels: s.labels,
      members: s.members,
      items: new Map(s.items.map((it) => [it.id, it])),
      // Not part of the snapshot: keep what events delivered (version-guarded).
      comments: this.base.comments,
      activity: this.base.activity,
    };
    this.deletedItems.clear();
    this._lastSeq = s.seq;
    this.hasSnapshot = true;
    this._status = "ready";
    this._needsReload = false;
    if (this.subscribedSeq !== null && s.seq < this.subscribedSeq) {
      // Events between the snapshot and the subscription start were never delivered.
      this._needsReload = true;
    }
    this.subscribedSeq = null;

    const buffered = this.buffer;
    this.buffer = [];
    this.flushing = true;
    try {
      for (const e of buffered) {
        if (e.seq <= this._lastSeq) {
          this.confirmByEcho(e); // already contained in the snapshot
          continue;
        }
        this.applyLive(e);
      }
    } finally {
      this.flushing = false;
    }
    this.publish();
  }

  /** Back to buffering for a reload; the last good state stays visible meanwhile. */
  beginResync(): void {
    if (this._status === "forbidden") return;
    this.hasSnapshot = false;
    this._needsReload = false;
    this.subscribedSeq = null;
    this.buffer = [];
  }

  markForbidden(): void {
    this._status = "forbidden";
    this.buffer = [];
    this.publish();
  }

  applyOptimistic(cmid: string, patch: Patch): void {
    this.pending.push({ cmid, patch, graceTimer: null });
    this.publish();
  }

  /** The mutation succeeded. Its patch stays until the echo replaces it (bounded by ECHO_GRACE_MS). */
  confirm(cmid: string): void {
    const p = this.pending.find((x) => x.cmid === cmid);
    if (!p || p.graceTimer !== null) return;
    p.graceTimer = this.clock.setTimeout(() => {
      p.graceTimer = null;
      this.dropPending(cmid);
    }, ECHO_GRACE_MS);
  }

  /** The mutation failed: undo its patch only. */
  rollback(cmid: string): void {
    this.dropPending(cmid);
  }

  // --- internals --------------------------------------------------------------

  private dropPending(cmid: string): boolean {
    const i = this.pending.findIndex((x) => x.cmid === cmid);
    if (i < 0) return false;
    const [p] = this.pending.splice(i, 1);
    if (p.graceTimer !== null) this.clock.clearTimeout(p.graceTimer);
    this.publish();
    return true;
  }

  private confirmByEcho(e: SyncEvent): void {
    const cmid = e.client_mutation_id;
    if (!cmid) return;
    const i = this.pending.findIndex((x) => x.cmid === cmid);
    if (i < 0) return;
    const [p] = this.pending.splice(i, 1);
    if (p.graceTimer !== null) this.clock.clearTimeout(p.graceTimer);
  }

  private markNeedsReload(): void {
    if (this._needsReload) return;
    this._needsReload = true;
    this.publish();
  }

  /** Applies one in-order event to base. Returns whether anything changed. */
  private applyLive(e: SyncEvent): boolean {
    if (this._needsReload) return false; // the reload covers it
    if (e.seq <= this._lastSeq) return false;
    if (e.seq !== this._lastSeq + 1) {
      this._needsReload = true;
      return true;
    }
    this._lastSeq = e.seq;
    this.confirmByEcho(e);
    const applied = this.applyToBase(e);
    if (applied && !this.flushing && e.actor_user_id !== this.myUserId && (e.type.startsWith("item.") || e.type.startsWith("comment."))) {
      for (const l of this.remoteListeners) l(e);
    }
    // Even a dropped event may have confirmed a pending patch; publish anyway.
    return true;
  }

  private applyToBase(e: SyncEvent): boolean {
    const b = this.base;
    switch (e.type) {
      case "item.created":
      case "item.updated": {
        const it = e.payload as Item;
        const local = b.items.get(it.id)?.version ?? 0;
        if (it.version <= Math.max(local, this.deletedItems.get(it.id) ?? 0)) return false;
        b.items.set(it.id, it);
        return true;
      }
      case "item.deleted": {
        const id = (e.payload as { id: string }).id;
        const v = e.version ?? 0;
        const local = b.items.get(id)?.version ?? 0;
        if (v <= local && b.items.has(id)) return false;
        b.items.delete(id);
        this.deletedItems.set(id, Math.max(v, this.deletedItems.get(id) ?? 0));
        return true;
      }
      case "comment.created":
      case "comment.updated": {
        const c = e.payload as Comment;
        const local = b.comments.get(c.id)?.version ?? 0;
        if (c.version <= Math.max(local, this.deletedComments.get(c.id) ?? 0)) return false;
        b.comments.set(c.id, c);
        return true;
      }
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
        for (const [iid, it] of b.items) {
          if (it.label_ids.includes(id)) b.items.set(iid, { ...it, label_ids: it.label_ids.filter((x) => x !== id) });
        }
        return true;
      }
      case "project.updated":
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
      project: b.project,
      statuses: b.statuses,
      labels: b.labels,
      members: b.members,
      // Copies: base maps are mutated in place by later events.
      items: new Map(b.items),
      comments: new Map(b.comments),
      activity: new Map(b.activity),
    };
    for (const p of this.pending) st = p.patch(st);
    return st;
  }

  private publish(): void {
    this.state = this.compute();
    for (const l of this.listeners) l();
  }
}
