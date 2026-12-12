/**
 * Resource limits (§5.6.7, G77) and the close codes collab → web (plan ruling
 * P12). The values are the spec's; `Limits` lets tests shrink a budget while
 * the mechanism stays the same.
 */

export const PREAUTH_TIMEOUT_MS = 5_000;
export const PREAUTH_MAX_MESSAGES = 8;
export const PREAUTH_MAX_BYTES = 64 * 1024;
export const PREAUTH_PER_IP = 20;
export const MAX_CONN_PER_USER = 10;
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
 * Plan addition (T16): V8 heap in use above which new connections are refused.
 * 300 documents × 2 MiB do not fit `mem_limit: 512m` (a Y.Doc takes ≈ 1.2× its
 * encoded size when typed, up to ≈ 13× for adversarial edit patterns), so the
 * document count alone cannot keep the process alive; this gate does.
 */
export const MAX_HEAP_USED_BYTES = 320 * 1024 * 1024;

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

export type Limits = {
  preauthTimeoutMs: number;
  preauthMaxMessages: number;
  preauthMaxBytes: number;
  preauthPerIp: number;
  maxConnPerUser: number;
  maxConnPerProcess: number;
  maxMsgPerSec: number;
  maxBytesPerMin: number;
  maxDocStateBytes: number;
  awarenessMaxBytes: number;
  awarenessPerSec: number;
  maxDocs: number;
  maxUnsavedBytes: number;
  maxHeapUsedBytes: number;
};

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  preauthTimeoutMs: PREAUTH_TIMEOUT_MS,
  preauthMaxMessages: PREAUTH_MAX_MESSAGES,
  preauthMaxBytes: PREAUTH_MAX_BYTES,
  preauthPerIp: PREAUTH_PER_IP,
  maxConnPerUser: MAX_CONN_PER_USER,
  maxConnPerProcess: MAX_CONN_PER_PROCESS,
  maxMsgPerSec: MAX_MSG_PER_SEC,
  maxBytesPerMin: MAX_BYTES_PER_MIN,
  maxDocStateBytes: MAX_DOC_STATE_BYTES,
  awarenessMaxBytes: AWARENESS_MAX_BYTES,
  awarenessPerSec: AWARENESS_PER_SEC,
  maxDocs: MAX_DOCS,
  maxUnsavedBytes: MAX_UNSAVED_BYTES,
  maxHeapUsedBytes: MAX_HEAP_USED_BYTES,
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
