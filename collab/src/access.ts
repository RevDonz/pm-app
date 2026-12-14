import { CheckError, MAX_CHECK_PAIRS, type ApiClient, type CheckFailure, type CheckPair, type CheckResult } from "./api.js";
import { log } from "./log.js";

/**
 * Connect checks in flight at once. Go serves 4 checks and loads together
 * (T7), so two leave room for the loads the same reconnects need and for the
 * 60 s re-check.
 */
export const MAX_CONNECT_CHECKS_IN_FLIGHT = 2;

/** Go's mode for the pair, or why there is none. */
export type AccessAnswer = CheckResult["mode"] | CheckFailure;

type Waiter = { pair: CheckPair; done: boolean; finish(answer: AccessAnswer): void };

/**
 * Asks Go's `check` about connections being opened. Many tabs reconnecting
 * together share a call: at most two are in flight, and whoever arrives
 * meanwhile waits for the next one (≤ 500 pairs). Nobody joins a call that has
 * already left: Go may have read the state before that person's grant was
 * written, or before they were removed.
 */
export class AccessChecker {
  private queue: Waiter[] = [];
  private inFlight = 0;
  private scheduled = false;

  constructor(
    private readonly api: Pick<ApiClient, "check">,
    private readonly timeoutMs: number,
  ) {}

  /**
   * The pair's mode; `api_slow` when Go gave no answer within `timeoutMs`, the
   * wait for a free call included. A pair the answer leaves out is `none`.
   */
  check(pair: CheckPair): Promise<AccessAnswer> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        pair,
        done: false,
        finish: (answer) => {
          if (waiter.done) return;
          waiter.done = true;
          clearTimeout(timer);
          resolve(answer);
        },
      };
      const timer = setTimeout(() => waiter.finish("api_slow"), this.timeoutMs);
      this.queue.push(waiter);
      this.schedule();
    });
  }

  /** Sends after the current event-loop turn, so connects that arrive together go together. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.queue = this.queue.filter((w) => !w.done); // gave up while queued
      while (this.inFlight < MAX_CONNECT_CHECKS_IN_FLIGHT && this.queue.length > 0) {
        void this.send(this.queue.splice(0, MAX_CHECK_PAIRS));
      }
    });
  }

  private async send(batch: Waiter[]): Promise<void> {
    this.inFlight += 1;
    const pairs = new Map(batch.map((w) => [key(w.pair), w.pair]));
    let timer: NodeJS.Timeout | undefined;
    try {
      // The client aborts the request itself at timeoutMs; the race only makes
      // sure that a call can never keep its slot longer than that.
      const results = await Promise.race([
        this.api.check([...pairs.values()], this.timeoutMs),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new CheckError("api_slow", "timeout")), this.timeoutMs);
        }),
      ]);
      const mode = new Map(results.map((r) => [key(r), r.mode]));
      for (const w of batch) w.finish(mode.get(key(w.pair)) ?? "none");
    } catch (err) {
      // Anything the client did not classify is a bad answer: it must not let anybody in.
      const reason = err instanceof CheckError ? err.reason : "bad_answer";
      const fields = { reason, pairs: pairs.size, error: err instanceof Error ? err : String(err) };
      if (reason === "bad_answer") log.error("collab access check failed", fields);
      else log.warn("collab access check failed", fields);
      for (const w of batch) w.finish(reason);
    } finally {
      clearTimeout(timer);
      this.inFlight -= 1;
      if (this.queue.length > 0) this.schedule();
    }
  }
}

function key(p: CheckPair): string {
  return `${p.pageId}/${p.userId}/${p.sessionId}`;
}
