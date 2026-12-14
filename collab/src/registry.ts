import * as Y from "yjs";
import { log } from "./log.js";
import { REJECTED_KEEP_MS } from "./limits.js";
import { DB_ORIGIN, type DocSaver } from "./saver.js";

type Entry = {
  saver: DocSaver;
  projectId: string;
  /** collab's own copy of a document Hocuspocus has unloaded while it was unsaved. */
  retained: Y.Doc | null;
  /** Encoded size of the retained copy (memory budget). */
  retainedBytes: number;
  /** Gives a retained page up that Go keeps refusing. */
  timer?: NodeJS.Timeout;
};

/**
 * Every page's saver, by page id (P15). A page is either *active* (Hocuspocus
 * holds its document) or *retained*: Hocuspocus unloaded it while changes were
 * still unsaved, so the registry keeps a copy and the saver keeps retrying. A new
 * load of that page merges the retained state into the new document and takes
 * the saver over, so "not unloaded while unsaved" holds regardless of
 * Hocuspocus's unload hooks. A retained page is dropped once it is clean.
 */
export class DocRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly rejectedKeepMs = REJECTED_KEEP_MS) {}

  get size(): number {
    return this.entries.size;
  }

  /** Registers the saver of a loaded (active) page. */
  track(pageId: string, saver: DocSaver, projectId: string): void {
    this.entries.set(pageId, { saver, projectId, retained: null, retainedBytes: 0 });
  }

  pageIds(): string[] {
    return [...this.entries.keys()];
  }

  get(pageId: string): DocSaver | undefined {
    return this.entries.get(pageId)?.saver;
  }

  /** The project the page was loaded from (the api's X-Page-Project). */
  projectOf(pageId: string): string | undefined {
    return this.entries.get(pageId)?.projectId;
  }

  /** The retained copy, if the page is retained. */
  retainedDoc(pageId: string): Y.Doc | null {
    return this.entries.get(pageId)?.retained ?? null;
  }

  /**
   * Keeps an unloaded document while it has unsaved changes: copies its state
   * (Hocuspocus destroys its own document) and moves the saver onto the copy.
   * A clean saver is dropped instead.
   */
  retain(pageId: string, doc: Y.Doc, saver: DocSaver): void {
    if (!saver.dirty) {
      this.drop(pageId);
      return;
    }
    const copy = new Y.Doc();
    const state = Y.encodeStateAsUpdate(doc);
    Y.applyUpdate(copy, state, DB_ORIGIN);
    saver.rebind(copy);
    const projectId = this.entries.get(pageId)?.projectId ?? "";
    const entry: Entry = { saver, projectId, retained: copy, retainedBytes: state.byteLength };
    this.entries.set(pageId, entry);
    entry.timer = setInterval(() => {
      // Only a page Go refuses as it is: nobody changes it, so no try can succeed.
      if (!saver.rejected) return;
      log.error("collab gave up a page that the api refuses", { pageId, bytes: state.byteLength });
      this.drop(pageId);
    }, this.rejectedKeepMs).unref();
    saver.markDirty(); // nobody is connected: no debounce to wait for
  }

  /**
   * On a new load: merges the retained state into `doc`, moves the saver onto it
   * and returns it (the page is active again). Null when the page is not retained.
   */
  takeOver(pageId: string, doc: Y.Doc): DocSaver | null {
    const e = this.entries.get(pageId);
    if (!e?.retained) return null;
    // Not DB_ORIGIN: these are unsaved changes (the saver is still dirty for them).
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(e.retained), "registry");
    e.saver.rebind(doc);
    clearInterval(e.timer);
    e.retained = null;
    e.retainedBytes = 0;
    // A saver sleeping in backoff (api down, no grant) tries again now.
    e.saver.retryNow();
    return e.saver;
  }

  /** Drops a retained page once its saver is clean. Active pages are left alone. */
  dropIfClean(pageId: string): void {
    const e = this.entries.get(pageId);
    if (e?.retained && !e.saver.dirty) this.drop(pageId);
  }

  /** Forgets the page and stops its saver (page deleted, or unloaded clean). */
  drop(pageId: string): void {
    const e = this.entries.get(pageId);
    if (!e) return;
    this.entries.delete(pageId);
    clearInterval(e.timer);
    e.saver.stop();
  }

  dirtyCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.saver.dirty) n += 1;
    return n;
  }

  unsavedBytes(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.saver.dirty) n += e.saver.unsavedBytes;
    return n;
  }

  /**
   * The memory budget of the global gate (MAX_UNSAVED_BYTES): unsaved changes of
   * every dirty page plus the full state of every retained copy (a retained copy
   * is a whole document kept only because it is unsaved).
   */
  budgetBytes(): number {
    let n = 0;
    for (const e of this.entries.values()) {
      if (e.saver.dirty) n += e.saver.unsavedBytes;
      n += e.retainedBytes;
    }
    return n;
  }

  /** Stores the given pages' dirty changes now, waiting at most timeoutMs (the re-check). */
  async flushPages(pageIds: string[], timeoutMs: number): Promise<void> {
    // A saver waiting out a failure or no-grant backoff is left alone (no extra load on a sick api).
    const savers = pageIds
      .map((id) => this.entries.get(id)?.saver)
      .filter((s): s is DocSaver => !!s && s.dirty && !s.backingOff);
    if (savers.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([Promise.all(savers.map((s) => s.flush(timeoutMs))), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Stores every dirty page now (no debounce; each saver stays single-flight)
   * until all are clean, or until `timeoutMs` has passed (SIGTERM: 20 s).
   */
  async flushAll(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let cancelled = false;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    const until = Date.now() + timeoutMs;
    const work = (async () => {
      for (let first = true; !cancelled; first = false) {
        // Each page Go refuses (422) gets one more try, not a loop.
        const dirty = [...this.entries.values()].filter((e) => e.saver.dirty && (first || !e.saver.rejected));
        const left = until - Date.now();
        if (dirty.length === 0 || left <= 0) return;
        await Promise.all(dirty.map((e) => e.saver.flush(left)));
      }
    })();
    try {
      await Promise.race([work, timeout]);
    } finally {
      cancelled = true;
      clearTimeout(timer);
    }
  }
}
