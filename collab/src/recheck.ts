import type { ApiClient, CheckPair } from "./api.js";
import { MAX_CHECK_PAIRS } from "./api.js";
import { CLOSE } from "./limits.js";
import { log } from "./log.js";

/** The re-check stores the pages' dirty changes first, waiting at most this long. */
export const RECHECK_FLUSH_MS = 3_000;
export const RECHECK_INTERVAL_MS = 60_000;

/** One connected (page, user, session) and how to close its connections. */
export type Triple = {
  pageId: string;
  userId: string;
  sessionId: string;
  projectId: string;
  /** Some connection of the triple is in write mode. */
  hasWriter: boolean;
  closeAll(code: number): void;
  closeWriters(code: number): void;
};

export type RecheckerOptions = {
  api: ApiClient;
  intervalMs?: number;
  /** The connected triples (of one project when given). */
  collect(projectId?: string): Triple[];
  /** Stores the given pages' dirty changes, waiting at most timeoutMs. */
  flush?(pageIds: string[], timeoutMs: number): Promise<void>;
};

/**
 * The 60 s re-check (G23, G76) and the Go-triggered `recheck {project_id}`:
 * every connected (page, user, session) goes to the api's `check` in batches of
 * 500. `none` closes the triple's connections, write → `read` closes its write
 * connections (the client reconnects with a read token); both with 4403. A
 * triple the answer leaves out is treated as `none` (fail closed). Pending
 * changes are stored first, so a user about to lose access does not lose the
 * words typed just before.
 */
export class Rechecker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly o: RecheckerOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return; // never overlap two periodic runs
      this.running = true;
      void this.runOnce().finally(() => {
        this.running = false;
      });
    }, this.o.intervalMs ?? RECHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * `flushFirst` (default: true for the periodic run, false for a Go-triggered
   * project run). Periodic: store pending changes, then check. Go-triggered: the
   * grant is already gone, so check and close first (a store now would only get
   * no_grant), then flush — those changes stay retained for a new grant.
   */
  async runOnce(projectId?: string, o: { flushFirst?: boolean } = {}): Promise<void> {
    const flushFirst = o.flushFirst ?? projectId === undefined;
    const triples = this.o.collect(projectId);
    if (triples.length === 0) return;
    const pageIds = [...new Set(triples.map((t) => t.pageId))];
    if (flushFirst) await this.flush(pageIds);
    for (let i = 0; i < triples.length; i += MAX_CHECK_PAIRS) {
      await this.checkBatch(triples.slice(i, i + MAX_CHECK_PAIRS));
    }
    if (!flushFirst) await this.flush(pageIds);
  }

  private async flush(pageIds: string[]): Promise<void> {
    try {
      await this.o.flush?.(pageIds, RECHECK_FLUSH_MS);
    } catch (err) {
      log.warn("collab recheck flush failed", { error: err instanceof Error ? err : String(err) });
    }
  }

  private async checkBatch(batch: Triple[]): Promise<void> {
    const pairs: CheckPair[] = batch.map((t) => ({ pageId: t.pageId, userId: t.userId, sessionId: t.sessionId }));
    let results;
    try {
      results = await this.o.api.check(pairs);
    } catch (err) {
      // Nothing is closed on a failed call; the next run (≤ 60 s) tries again.
      log.warn("collab recheck failed", { pairs: pairs.length, error: err instanceof Error ? err : String(err) });
      return;
    }
    const mode = new Map(results.map((r) => [`${r.pageId}/${r.userId}/${r.sessionId}`, r.mode]));
    let closed = 0;
    for (const t of batch) {
      const m = mode.get(`${t.pageId}/${t.userId}/${t.sessionId}`) ?? "none";
      if (m === "none") {
        t.closeAll(CLOSE.FORBIDDEN);
        closed += 1;
      } else if (m === "read" && t.hasWriter) {
        t.closeWriters(CLOSE.FORBIDDEN);
        closed += 1;
      }
    }
    if (closed > 0) log.info("collab recheck closed connections", { triples: closed });
  }
}
