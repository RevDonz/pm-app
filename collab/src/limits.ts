import v8 from "node:v8";

/**
 * Resource limits (§5.6.7, G77) and the close codes collab → web (plan ruling
 * P12). The values are the spec's; `Limits` lets tests shrink a budget while
 * the mechanism stays the same.
 */

export const PREAUTH_TIMEOUT_MS = 5_000;
export const PREAUTH_MAX_MESSAGES = 8;
export const PREAUTH_MAX_BYTES = 64 * 1024;
/**
 * Pre-auth sockets per IP (IPv6 per /64). The spec says 20; controller ruling
 * (AppSec N1, T16 fix round 2): 5, under the global cap of 100.
 */
export const PREAUTH_PER_IP = 5;
/** Plan addition (AppSec M4): pre-auth sockets in the whole process (IPv6 per-IP keys are /64). */
export const PREAUTH_GLOBAL = 100;
export const MAX_CONN_PER_USER = 10;
/** Plan addition (AppSec L2): distinct documents one user may have open at once. */
export const MAX_DOCS_PER_USER = 20;
export const MAX_CONN_PER_PROCESS = 500;
export const MAX_MSG_PER_SEC = 30;
export const MAX_BYTES_PER_MIN = 4 * 1024 * 1024;
/** `ws` maxPayload: a larger frame closes 1009 before it is read. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;
/** G22: checked before an update is applied (and by Go at store: 413). */
export const MAX_DOC_STATE_BYTES = 2 * 1024 * 1024;
export const AWARENESS_MAX_BYTES = 4 * 1024;
export const AWARENESS_PER_SEC = 5;
/** Documents in memory, retained (unloaded but unsaved) ones included. */
export const MAX_DOCS = 300;
/** Unsaved changes plus the state of every retained copy. */
export const MAX_UNSAVED_BYTES = 128 * 1024 * 1024;
/**
 * Plan addition (T16): new connections are refused once the V8 heap in use passes
 * this share of the heap limit. 300 documents × 2 MiB do not fit `mem_limit:
 * 512m` (a Y.Doc takes ≈ 1.2× its encoded size when typed, up to ≈ 13× for
 * adversarial edit patterns), so the document count alone cannot keep the
 * process alive. Derived from `v8.getHeapStatistics().heap_size_limit` (set it
 * with `--max-old-space-size`, e.g. 256 under mem_limit 512m: heap_size_limit
 * 448 MiB, gate ≈ 314 MiB; 384 would put the gate at ≈ 403 MiB), never a constant
 * that could sit above the real limit.
 */
export const HEAP_GATE_RATIO = 0.7;
export function heapGateBytes(heapSizeLimit = v8.getHeapStatistics().heap_size_limit): number {
  return Math.floor(heapSizeLimit * HEAP_GATE_RATIO);
}
/** The size gate measures a document exactly at most this often. */
export const SIZE_MEASURE_INTERVAL_MS = 1_000;
/**
 * One update is stopped after this long, and the page is loaded again: while it is
 * applied every page stands still. Measured: an honest 1 MiB update takes about
 * half a second, deleting 20,000 paragraphs at once two, 30,000 almost four.
 */
export const MAX_UPDATE_MS = 4_000;
/** The same for reading a stored page; one that takes longer is not opened (4503). */
export const MAX_LOAD_MS = 5_000;
/** Time one person's updates may take per minute, on all sockets together; then 4429 until some of it has run off. */
export const MAX_WORK_MS_PER_MIN = 10_000;
/**
 * Updates of a socket that build on a change which has not arrived (typing right
 * after a reconnect, before the offline changes are asked for; or after an update
 * refused with page_busy) wait at most this many, this big, this long: then 4409.
 */
export const GAP_MAX_MESSAGES = 64;
export const GAP_MAX_BYTES = 256 * 1024;
export const GAP_MAX_MS = 10_000;
/** A page that Go refuses (422) and nobody has open is given up after this, with an error in the log. */
export const REJECTED_KEEP_MS = 60 * 60_000;
/** A rejected or closing socket that ignores the close handshake is cut after this. */
export const CLOSE_GRACE_MS = 1_000;
/** Revocations (recheck / disconnect) are remembered this long: a token lives ≤ 65 s. */
export const REVOCATION_WINDOW_MS = 65_000;

/**
 * The access check of a connect waits at most this long for Go, queueing
 * included. A repeat (a revocation noted meanwhile) starts only within the same
 * time, so the whole check stays below 2 × 2 s < PREAUTH_TIMEOUT_MS.
 */
export const ACCESS_CHECK_TIMEOUT_MS = 2_000;
/** A connection let in without an answer is checked again this often until Go answers. */
export const UNVERIFIED_RECHECK_MS = 5_000;
/** … and closed when Go gives nothing but bad answers (a wrong secret, a 500) for this long. */
export const UNVERIFIED_MAX_BAD_MS = 30_000;

/** Close codes (P12 table). */
export const CLOSE = Object.freeze({
  MALFORMED: 4400,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  LOAD_REFUSED: 4404,
  PAGE_DELETED: 4410,
  RATE_LIMITED: 4429,
  BUSY: 4503,
  TOO_BIG: 1009,
});

/**
 * Code and reason of every close that an update causes. The web's half of this
 * table is CLOSE_CODES and CLOSE_REASONS in web/src/lib/collab.ts.
 */
export const CLOSE_UPDATE = Object.freeze({
  /** It does not decode. */
  malformed: { code: CLOSE.MALFORMED, reason: "malformed" },
  /** No editor of ours makes such a change. */
  hostile: { code: CLOSE.MALFORMED, reason: "refused" },
  /** A node or mark this version does not know: the tab is newer than collab (a rollback). Connecting again cannot help. */
  schema: { code: 4406, reason: "schema" },
  /** Changes are missing in front of what the client sends: it has to connect again, which sends everything. */
  resync: { code: 4409, reason: "resync" },
  /** This person's updates have taken too much time: connect again later. */
  work: { code: CLOSE.RATE_LIMITED, reason: "work" },
});

export type Limits = {
  preauthTimeoutMs: number;
  accessCheckTimeoutMs: number;
  unverifiedRecheckMs: number;
  unverifiedMaxBadMs: number;
  preauthMaxMessages: number;
  preauthMaxBytes: number;
  preauthPerIp: number;
  preauthGlobal: number;
  maxConnPerUser: number;
  maxDocsPerUser: number;
  maxConnPerProcess: number;
  maxMsgPerSec: number;
  maxBytesPerMin: number;
  maxDocStateBytes: number;
  awarenessMaxBytes: number;
  awarenessPerSec: number;
  maxDocs: number;
  maxUnsavedBytes: number;
  maxHeapUsedBytes: number;
  updateMs: number;
  workMsPerMin: number;
  gapMessages: number;
  gapBytes: number;
  gapMs: number;
  rejectedKeepMs: number;
};

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  preauthTimeoutMs: PREAUTH_TIMEOUT_MS,
  accessCheckTimeoutMs: ACCESS_CHECK_TIMEOUT_MS,
  unverifiedRecheckMs: UNVERIFIED_RECHECK_MS,
  unverifiedMaxBadMs: UNVERIFIED_MAX_BAD_MS,
  preauthMaxMessages: PREAUTH_MAX_MESSAGES,
  preauthMaxBytes: PREAUTH_MAX_BYTES,
  preauthPerIp: PREAUTH_PER_IP,
  preauthGlobal: PREAUTH_GLOBAL,
  maxConnPerUser: MAX_CONN_PER_USER,
  maxDocsPerUser: MAX_DOCS_PER_USER,
  maxConnPerProcess: MAX_CONN_PER_PROCESS,
  maxMsgPerSec: MAX_MSG_PER_SEC,
  maxBytesPerMin: MAX_BYTES_PER_MIN,
  maxDocStateBytes: MAX_DOC_STATE_BYTES,
  awarenessMaxBytes: AWARENESS_MAX_BYTES,
  awarenessPerSec: AWARENESS_PER_SEC,
  maxDocs: MAX_DOCS,
  maxUnsavedBytes: MAX_UNSAVED_BYTES,
  maxHeapUsedBytes: heapGateBytes(),
  updateMs: MAX_UPDATE_MS,
  workMsPerMin: MAX_WORK_MS_PER_MIN,
  gapMessages: GAP_MAX_MESSAGES,
  gapBytes: GAP_MAX_BYTES,
  gapMs: GAP_MAX_MS,
  rejectedKeepMs: REJECTED_KEEP_MS,
});

/**
 * A sliding-window budget: `hit(now, amount)` adds `amount` and returns false
 * when the total within the last `windowMs` would exceed `max` (the refused
 * amount is not counted).
 */
export class WindowCounter {
  private readonly entries: Array<[number, number]> = [];
  private head = 0;
  private total = 0;

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
  ) {}

  hit(now: number, amount = 1): boolean {
    while (this.head < this.entries.length && this.entries[this.head]![0] <= now - this.windowMs) {
      this.total -= this.entries[this.head]![1];
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries.splice(0, this.head);
      this.head = 0;
    }
    if (this.total + amount > this.max) return false;
    this.entries.push([now, amount]);
    this.total += amount;
    return true;
  }
}

/**
 * Work per key (a user), in ms, that runs off evenly over a minute. `spent` is
 * asked before the work is done, `add` afterwards: the last piece may go over, and
 * then nothing more is done until that has run off.
 */
export class WorkBudget {
  private readonly debts = new Map<string, { ms: number; at: number }>();

  constructor(private readonly maxMs: number) {}

  spent(key: string, now: number): boolean {
    return this.debt(key, now) >= this.maxMs;
  }

  add(key: string, ms: number, now: number): void {
    const total = this.debt(key, now) + ms;
    if (this.debts.size > 1_000) for (const other of [...this.debts.keys()]) if (this.debt(other, now) === 0) this.debts.delete(other);
    this.debts.set(key, { ms: total, at: now });
  }

  private debt(key: string, now: number): number {
    const d = this.debts.get(key);
    return d ? Math.max(0, d.ms - ((now - d.at) / 60_000) * this.maxMs) : 0;
  }
}
