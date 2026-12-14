import * as Y from "yjs";
import type { ApiClient, StoreOutcome } from "./api.js";
import { pageContent } from "./content.js";
import { log } from "./log.js";
import type { StatelessMsg } from "./stateless.js";

/**
 * Transaction origin for state that came from the database (load, 409 merge).
 * Shaped as a Hocuspocus local origin with `skipStoreHooks`, so Hocuspocus does
 * not schedule a store for it, and with no user context, so nobody is attributed.
 * The saver ignores it: DB state is not an unsaved change.
 */
export const DB_ORIGIN = Object.freeze({ source: "local" as const, skipStoreHooks: true, context: {}, db: true });

/** After this many consecutive failures the clients are told `save_failing`. */
export const SAVE_FAILING_AFTER = 10;
/** 409s in a row before backing off (two processes racing on one page). */
const STALE_STREAK_BEFORE_BACKOFF = 3;
/** While a flush (SIGTERM) waits, no backoff sleep is longer than this. */
export const FLUSH_MAX_SLEEP_MS = 1_000;
/** 403 no_grant on store: retried at the backoff ceiling … */
export const NO_GRANT_RETRY_MS = 60_000;
/** … this many times (≈ 15 min), then the changes are given up (logged). */
export const NO_GRANT_MAX_ATTEMPTS = 15;

/** Backoff after the n-th consecutive failure (n ≥ 1): 1, 2, 4, 8, 16, 32, 60, 60 … s. */
export function backoffMs(n: number): number {
  return Math.min(2 ** (Math.max(1, n) - 1), 60) * 1_000;
}

export type DocSaverOptions = {
  pageId: string;
  doc: Y.Doc;
  api: ApiClient;
  /** Sends a stateless message to every connection of the document. */
  broadcast(msg: StatelessMsg): void;
  /** Closes every connection of the document (410 → 4410 ""). */
  close(code: number, reason: string): void;
  /** Waits between retries; injectable for tests. */
  sleep?(ms: number): Promise<void>;
  /** Called whenever the saver becomes idle with nothing unsaved (the registry drops retained docs). */
  onIdle?(): void;
  /** Merges the database state into the document (409); Y.applyUpdate with DB_ORIGIN by default. */
  merge?(doc: Y.Doc, state: Uint8Array): void;
};

/**
 * The monotonic single-flight saver of one page (G68, §5.6.7).
 *
 * - At most one `store` per document is in flight. Every attempt, retries
 *   included, encodes the document state *at its own start*
 *   (`Y.encodeStateAsUpdate`, `pageContent(doc)`), never a
 *   payload captured earlier, so a later attempt never carries less than an
 *   earlier one.
 * - Every store carries `base_rev`; Go accepts it only if the DB is still at that
 *   rev, else 409 with the DB state, which is merged (CRDT: nothing is lost) and
 *   stored again at once. So neither a retry storm, nor an api restart with two
 *   saves pending, nor an old process still flushing can roll the DB back.
 * - A local change marks the document dirty at once; the store itself starts on
 *   `markDirty()` (the Hocuspocus debounce, 2 s / max 10 s) or `flush()`, and a
 *   change that arrives while a store runs triggers one more store right after.
 */
export class DocSaver {
  /** The content_rev the document's state is based on. */
  baseRev = 0;

  private doc: Y.Doc;
  private readonly pageId: string;
  private readonly api: ApiClient;
  private readonly o: DocSaverOptions;
  private readonly sleepFn: (ms: number) => Promise<void>;

  /** Local changes not yet sent in an attempt that succeeded. */
  private pending = false;
  private _full = false;
  private _gone = false;
  private stopped = false;
  private running: Promise<void> | null = null;
  private failures = 0;
  private staleStreak = 0;
  /** Bytes of local updates since the last success (an estimate for the global limit). */
  private pendingBytes = 0;
  /** Editors since the last success, with the change sequence of their last edit. */
  private readonly editors = new Map<string, number>();
  private lastEditor: { id: string; seq: number } | null = null;
  private seq = 0;
  private wake: (() => void) | null = null;
  /** Until this instant (a flush's deadline) backoff sleeps are capped at FLUSH_MAX_SLEEP_MS. */
  private flushUntil = 0;
  private noGrantStreak = 0;
  /** Changes were given up (no grant): the document holds more than the database until a store succeeds. */
  private gaveUp = false;
  /** Go refused (422) the document as it was at this change: not sent again until it changes. */
  private rejectedAt: number | null = null;

  constructor(o: DocSaverOptions) {
    this.o = o;
    this.pageId = o.pageId;
    this.api = o.api;
    this.doc = o.doc;
    this.sleepFn = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.doc.on("update", this.onUpdate);
  }

  /** True while there are local changes that no successful store has confirmed. */
  get dirty(): boolean {
    // A full document's changes cannot be stored any more: not dirty (it would
    // otherwise be retained and flushed forever).
    return !this._gone && !this.stopped && !this._full && (this.pending || this.running !== null);
  }

  /** True while the database has everything that is in the document. */
  get saved(): boolean {
    return !this.pending && !this.running && !this._full && !this._gone && !this.stopped && !this.gaveUp;
  }

  /** True after Go's 413: nothing more is stored. (The pre-apply gate does not set it.) */
  get full(): boolean {
    return this._full;
  }

  /** True while the saver waits out a failure or no-grant backoff. */
  get backingOff(): boolean {
    return this.failures > 0 || this.noGrantStreak > 0 || this.rejected;
  }

  /** True while Go refuses the document as it is (422): unsaved, and waiting for a change. */
  get rejected(): boolean {
    return this.rejectedAt === this.seq;
  }

  /** True after a 410: the page is deleted; nothing more is stored. */
  get gone(): boolean {
    return this._gone;
  }

  /** The Y.Doc the saver currently follows (Hocuspocus's document, or a retained copy). */
  get document(): Y.Doc {
    return this.doc;
  }

  get unsavedBytes(): number {
    return this.pendingBytes;
  }

  /** Requests a store of the pending changes (no-op when there are none). */
  markDirty(): void {
    this.kick();
  }

  /** Records that `userId` changed the document (onChange of a connection). */
  noteEditor(userId: string): void {
    this.seq += 1;
    this.editors.set(userId, this.seq);
    this.lastEditor = { id: userId, seq: this.seq };
  }

  /** Marks the document full (Go answered 413): it cannot be stored any more; stores stop. */
  markFull(): void {
    this._full = true;
    this.wakeUp();
  }

  /**
   * Stores now, without waiting for the debounce, and resolves once nothing is
   * unsaved, the saver cannot store any more (full, gone, stopped), or
   * `timeoutMs` has passed (default 20 s, the SIGTERM window). Until that
   * deadline backoff sleeps are capped at 1 s and a sleep in progress is cut
   * short; after it the normal backoff resumes, so a flush that gave up never
   * turns into a retry storm. The store stays single-flight throughout.
   */
  async flush(timeoutMs = 20_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    this.flushUntil = Math.max(this.flushUntil, until);
    this.rejectedAt = null; // once more, also when Go refused it before
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"timeout">((r) => {
      timer = setTimeout(() => r("timeout"), timeoutMs);
      timer.unref?.();
    });
    try {
      for (;;) {
        this.kick();
        this.wakeUp();
        const run = this.running;
        if (!run) return;
        if ((await Promise.race([run, deadline])) === "timeout") return;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Cuts a backoff sleep short and stores now if something is pending (the
   * registry calls it when a new load takes a retained page over: a fresh grant
   * and a fresh connection are a reason to try again at once).
   */
  retryNow(): void {
    this.noGrantStreak = 0;
    this.rejectedAt = null;
    this.kick();
    this.wakeUp();
  }

  /** Moves the saver onto another Y.Doc (the registry hands it to a new Hocuspocus document). */
  rebind(doc: Y.Doc): void {
    if (doc === this.doc) return;
    this.doc.off("update", this.onUpdate);
    this.doc = doc;
    doc.on("update", this.onUpdate);
  }

  /** Stops for good (evicted or dropped): no further store is started. */
  stop(): void {
    this.stopped = true;
    this.doc.off("update", this.onUpdate);
    this.wakeUp();
  }

  private readonly onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === DB_ORIGIN) return;
    this.seq += 1;
    this.pending = true;
    this.pendingBytes += update.byteLength;
  };

  private kick(): void {
    if (this.running || !this.pending || this.rejected || this._full || this._gone || this.stopped) return;
    const run = this.loop().finally(() => {
      if (this.running === run) this.running = null;
      // A change that landed between the loop's last check and here: one more store.
      if (this.pending) this.kick();
      if (!this.dirty) this.o.onIdle?.();
    });
    this.running = run;
  }

  private wakeUp(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private async sleep(ms: number): Promise<void> {
    const wait = Date.now() < this.flushUntil ? Math.min(ms, FLUSH_MAX_SLEEP_MS) : ms;
    await Promise.race([this.sleepFn(wait), new Promise<void>((r) => (this.wake = r))]);
    this.wake = null;
  }

  private async loop(): Promise<void> {
    while (this.pending && !this.rejected && !this._full && !this._gone && !this.stopped) {
      // Snapshot at the attempt's start: what this attempt covers.
      this.pending = false;
      const startSeq = this.seq;
      const startBytes = this.pendingBytes;
      const editorIds = [...this.editors.keys()];
      const lastEditorId = this.lastEditor?.id ?? null;

      let outcome: StoreOutcome;
      let state: Uint8Array;
      let content: unknown;
      try {
        state = Y.encodeStateAsUpdate(this.doc);
        content = pageContent(this.doc);
      } catch (err) {
        // The document itself is the problem: trying the same again cannot help.
        log.error("collab page cannot be converted", { pageId: this.pageId, error: err instanceof Error ? err : String(err) });
        this.reject(startSeq);
        continue;
      }
      try {
        outcome = await this.api.store({ pageId: this.pageId, baseRev: this.baseRev, state, content, editorIds, lastEditorId });
      } catch (err) {
        log.warn("collab store failed", { pageId: this.pageId, error: err instanceof Error ? err : String(err) });
        outcome = { kind: "retry", status: 0 };
      }
      if (this._gone || this.stopped) return;

      switch (outcome.kind) {
        case "ok": {
          this.baseRev = outcome.contentRev;
          this.gaveUp = false;
          this.failures = 0;
          this.staleStreak = 0;
          this.noGrantStreak = 0;
          this.pendingBytes = Math.max(0, this.pendingBytes - startBytes);
          // Editors whose last edit is covered by this store are done.
          for (const [id, s] of this.editors) if (s <= startSeq) this.editors.delete(id);
          if (this.lastEditor && this.lastEditor.seq <= startSeq) this.lastEditor = null;
          // Only when that was everything: a change accepted while the store ran
          // would otherwise be shown as saved. The next store says it.
          if (!this.pending) this.o.broadcast({ type: "saved", content_rev: outcome.contentRev });
          break;
        }
        case "stale": {
          // Merge the DB state (another process saved), then store again at once.
          try {
            // An empty state (rev 0, or a restored backup without one) has nothing to merge.
            if (outcome.state.byteLength > 0) {
              if (this.o.merge) this.o.merge(this.doc, outcome.state);
              else Y.applyUpdate(this.doc, outcome.state, DB_ORIGIN);
            }
          } catch (err) {
            log.error("collab stale state not applicable", { pageId: this.pageId, error: err instanceof Error ? err : String(err) });
            this.pending = true;
            await this.fail();
            break;
          }
          this.baseRev = outcome.contentRev;
          this.pending = true;
          this.staleStreak += 1;
          if (this.staleStreak > STALE_STREAK_BEFORE_BACKOFF) {
            await this.sleep(backoffMs(this.staleStreak - STALE_STREAK_BEFORE_BACKOFF));
          }
          break;
        }
        case "too_large":
          this._full = true;
          this.o.broadcast({ type: "page_full" });
          log.warn("collab page full", { pageId: this.pageId });
          break;
        case "rejected":
          this.reject(startSeq);
          log.warn("collab store rejected", { pageId: this.pageId });
          break;
        case "gone":
          this._gone = true;
          this.pending = false;
          this.o.close(4410, "");
          return;
        case "no_grant":
          // Nobody holds a live write grant (e.g. every editor's session ended
          // while a save was pending). Keep the changes: a new load with a fresh
          // grant takes the page over and stores them. Retry at the ceiling; give
          // up after ≈ 15 min so a page nobody reopens does not live forever.
          this.noGrantStreak += 1;
          if (this.noGrantStreak >= NO_GRANT_MAX_ATTEMPTS) {
            log.error("collab gave up unsaved changes without a write grant", {
              pageId: this.pageId,
              bytes: this.pendingBytes,
            });
            this.noGrantStreak = 0;
            this.pendingBytes = 0;
            this.gaveUp = true;
            break;
          }
          this.pending = true;
          log.warn("collab store has no write grant", { pageId: this.pageId, attempts: this.noGrantStreak });
          await this.sleep(NO_GRANT_RETRY_MS);
          break;
        case "retry":
          this.pending = true;
          log.warn("collab store will be retried", { pageId: this.pageId, status: outcome.status, failures: this.failures + 1 });
          await this.fail();
          break;
      }
    }
  }

  /**
   * P16: not retried as it is; the next change (or a repair) stores again. It
   * stays unsaved: dropped, the text typed since the last save would be gone
   * when the last person leaves.
   */
  private reject(seq: number): void {
    this.failures = 0;
    this.pending = true;
    this.rejectedAt = seq;
    this.o.broadcast({ type: "save_rejected" });
  }

  private async fail(): Promise<void> {
    this.failures += 1;
    if (this.failures >= SAVE_FAILING_AFTER) this.o.broadcast({ type: "save_failing" });
    await this.sleep(backoffMs(this.failures));
  }
}
