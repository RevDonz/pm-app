import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { CheckError, type ApiClient, type CheckFailure, type CheckPair, type CheckResult, type LoadResult, type StoreOutcome, type StoreRequest } from "../src/api.js";
import { pageText, textIn } from "./ydoc.js";

/** One page as the Go api holds it. */
export type FakePage = {
  projectId: string;
  rev: number;
  /** ydoc_state: replaced wholesale by every accepted store, like Go. */
  state: Uint8Array;
  deleted: boolean;
  grant: boolean;
};

export type StoreCall = {
  req: StoreRequest;
  /** Text "t" of the state sent, decoded at the time of the call. */
  text: string;
  /** What the fake answered. */
  outcome?: StoreOutcome;
};

/**
 * The api's internal endpoints with Go's semantics (§5.6.4): a store whose
 * base_rev is not the current content_rev gets 409 stale_store with the DB state;
 * an accepted store replaces the state and bumps the rev. Scripts and a gate let
 * tests inject failures and hold requests "in the network".
 *
 * The C1 invariant is checked on every accepted store: the new state must contain
 * the current DB state (Y.snapshotContainsUpdate), i.e. no store ever overwrites
 * a newer state with an older one. Breaches are collected in `violations`.
 */
export class FakeGo implements ApiClient {
  readonly pages = new Map<string, FakePage>();
  readonly stores: StoreCall[] = [];
  readonly loads: string[] = [];
  readonly violations: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** Everything fails: load → unavailable, store → retry 503. */
  down = false;
  /** Only stores fail (retry 503); loads work. */
  storeDown = false;
  /** Stores answered by the sha256 no-op path (identical state: 200, rev unchanged). */
  noOps = 0;
  /** Consecutive 409s for the same base_rev (a saver that does not advance). */
  private staleRun = { baseRev: -1, count: 0 };
  private loadGate: Promise<void> | null = null;
  /** Consumed one per store call before the Go semantics ("go" = use them). */
  storeScript: Array<StoreOutcome | "go"> = [];
  /** Consumed one per load call before the Go semantics. */
  loadScript: Array<LoadResult | "go"> = [];
  private gate: Promise<void> | null = null;
  private waiters: Array<() => void> = [];

  addPage(o: { pageId?: string; projectId?: string; text?: string } = {}): { pageId: string; projectId: string } {
    const pageId = o.pageId ?? randomUUID();
    const projectId = o.projectId ?? randomUUID();
    const doc = new Y.Doc();
    textIn(doc).insert(0, o.text ?? "");
    this.pages.set(pageId, {
      projectId,
      rev: o.text ? 1 : 0,
      state: Y.encodeStateAsUpdate(doc),
      deleted: false,
      grant: true,
    });
    return { pageId, projectId };
  }

  /** Simulates another collab process editing the page and storing it. */
  storeFromElsewhere(pageId: string, edit: (doc: Y.Doc) => void): void {
    const page = this.pages.get(pageId)!;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, page.state);
    edit(doc);
    page.state = Y.encodeStateAsUpdate(doc);
    page.rev += 1;
  }

  text(pageId: string): string {
    return textOf(this.pages.get(pageId)!.state);
  }

  /** Holds every store until the returned release() (requests arriving at Go later). */
  hold(): () => void {
    let release!: () => void;
    this.gate = new Promise<void>((r) => (release = r));
    const gate = this.gate;
    return () => {
      if (this.gate === gate) this.gate = null;
      release();
    };
  }

  /**
   * Holds every load until release(). The answer is computed when the load
   * arrives (the DB state Go read), and only delivered on release.
   */
  holdLoads(): () => void {
    let release!: () => void;
    this.loadGate = new Promise<void>((r) => (release = r));
    return () => {
      this.loadGate = null;
      release();
    };
  }

  /** Resolves when `n` stores have been received (counting from the start). */
  storesReached(n: number): Promise<void> {
    if (this.stores.length >= n) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (this.stores.length >= n) resolve();
        else this.waiters.push(check);
      };
      this.waiters.push(check);
    });
  }

  async load(pageId: string): Promise<LoadResult> {
    this.loads.push(pageId);
    const gate = this.loadGate;
    const answer = this.decideLoad(pageId);
    if (gate) await gate;
    if (this.loadDelayMs > 0) await this.inReadSlot(this.loadDelayMs);
    return answer;
  }

  /** Takes one of Go's read slots for `ms`. */
  private async inReadSlot(ms: number): Promise<void> {
    while (this.reads >= this.readSlots) await new Promise<void>((r) => this.readQueue.push(r));
    this.reads += 1;
    this.maxReadsInFlight = Math.max(this.maxReadsInFlight, this.reads);
    await new Promise((r) => setTimeout(r, ms));
    this.reads -= 1;
    this.readQueue.shift()?.();
  }

  private decideLoad(pageId: string): LoadResult {
    const scripted = this.loadScript.shift();
    if (scripted && scripted !== "go") return scripted;
    if (this.down) return { kind: "unavailable", status: 503 };
    const page = this.pages.get(pageId);
    if (!page) return { kind: "not_found" };
    if (page.deleted) return { kind: "deleted" };
    if (!page.grant) return { kind: "no_grant" };
    return { kind: "ok", state: page.state.slice(), projectId: page.projectId, contentRev: page.rev };
  }

  async store(req: StoreRequest): Promise<StoreOutcome> {
    const call: StoreCall = { req: { ...req, state: req.state.slice() }, text: textOf(req.state) };
    this.stores.push(call);
    for (const w of this.waiters.splice(0)) w();
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      // A request waits for the gate that existed when it arrived (a later hold()
      // only holds later requests).
      const gate = this.gate;
      if (gate) await gate;
      call.outcome = this.decide(req);
      return call.outcome;
    } finally {
      this.inFlight -= 1;
    }
  }

  private decide(req: StoreRequest): StoreOutcome {
    const scripted = this.storeScript.shift();
    if (scripted && scripted !== "go") return scripted;
    if (this.down || this.storeDown) return { kind: "retry", status: 503 };
    const page = this.pages.get(req.pageId);
    if (!page || page.deleted) return { kind: "gone" }; // 404 and 410 alike
    if (!page.grant) return { kind: "no_grant" };
    if (req.baseRev !== page.rev) {
      // Tripwire: a saver that keeps sending the same stale base_rev never
      // converges. Fail the test cleanly instead of looping forever.
      this.staleRun = this.staleRun.baseRev === req.baseRev ? { baseRev: req.baseRev, count: this.staleRun.count + 1 } : { baseRev: req.baseRev, count: 1 };
      if (this.staleRun.count >= 5) {
        this.violations.push(`409 loop: base_rev ${req.baseRev} sent ${this.staleRun.count} times`);
        return { kind: "gone" };
      }
      return { kind: "stale", contentRev: page.rev, state: page.state.slice() };
    }
    this.staleRun = { baseRev: -1, count: 0 };
    if (!goAccepts(req.content)) return { kind: "rejected" };
    // Go step 4: the same state (sha256) → 200, no UPDATE, rev unchanged.
    if (Buffer.from(req.state).equals(Buffer.from(page.state))) {
      this.noOps += 1;
      return { kind: "ok", contentRev: page.rev, emitted: false };
    }
    if (!containsState(req.state, page.state)) {
      this.violations.push(`rev ${page.rev}: stored state does not contain the DB state`);
    }
    page.state = req.state.slice();
    page.rev += 1;
    return { kind: "ok", contentRev: page.rev, emitted: false };
  }

  /** Every check call, as received. */
  readonly checks: CheckPair[][] = [];
  /** Overrides the mode per pair (default: write for a live page with a grant, else none). */
  checkMode: ((p: CheckPair) => CheckResult["mode"]) | null = null;
  /** Only checks fail; loads and stores work. */
  checkDown = false;
  /** How a failing check fails. */
  checkFailure: CheckFailure = "api_unreachable";
  /** Go's slots shared by load and check (4 in Go; unlimited unless set). */
  readSlots = Infinity;
  maxReadsInFlight = 0;
  loadDelayMs = 0;
  private reads = 0;
  private readQueue: Array<() => void> = [];
  /** How long every check takes. */
  checkDelayMs = 0;
  checksInFlight = 0;
  maxChecksInFlight = 0;
  private checkGate: Promise<void> | null = null;

  /**
   * Holds every check arriving until release(). Like a held load, the answer is
   * the state at arrival (what Go read), only delivered on release.
   */
  holdChecks(): () => void {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this.checkGate = gate;
    return () => {
      if (this.checkGate === gate) this.checkGate = null;
      release();
    };
  }

  async check(pairs: CheckPair[]): Promise<CheckResult[]> {
    this.checks.push(pairs.map((p) => ({ ...p })));
    this.checksInFlight += 1;
    this.maxChecksInFlight = Math.max(this.maxChecksInFlight, this.checksInFlight);
    try {
      const gate = this.checkGate;
      const down = this.down || this.checkDown;
      const answer = pairs.map((p) => ({ ...p, mode: this.decideCheck(p) }));
      if (gate) await gate;
      if (this.checkDelayMs > 0) await this.inReadSlot(this.checkDelayMs);
      if (down) throw new CheckError(this.checkFailure, "scripted");
      return answer;
    } finally {
      this.checksInFlight -= 1;
    }
  }

  private decideCheck(p: CheckPair): CheckResult["mode"] {
    if (this.checkMode) return this.checkMode(p);
    const page = this.pages.get(p.pageId);
    return page && page.grant && !page.deleted ? "write" : "none";
  }
}

/** NormalizePageDoc's limits: a "doc", at most 64 levels and 200,000 objects. */
function goAccepts(content: unknown): boolean {
  type Node = { type?: unknown; content?: unknown };
  let level = [JSON.parse(JSON.stringify(content)) as Node];
  if (level[0]?.type !== "doc") return false;
  let nodes = 0;
  for (let depth = 1; level.length > 0; depth++) {
    nodes += level.length;
    if (depth > 64 || nodes > 200_000) return false;
    level = level.flatMap((n) => (Array.isArray(n.content) ? (n.content as Node[]) : []));
  }
  return true;
}

export function textOf(state: Uint8Array): string {
  const doc = new Y.Doc();
  if (state.byteLength > 0) Y.applyUpdate(doc, state);
  return pageText(doc);
}

/** True when `outer` already contains everything in `inner` (inserts and deletes). */
export function containsState(outer: Uint8Array, inner: Uint8Array): boolean {
  if (inner.byteLength === 0) return true;
  const doc = new Y.Doc({ gc: false });
  if (outer.byteLength > 0) Y.applyUpdate(doc, outer);
  return Y.snapshotContainsUpdate(Y.snapshot(doc), inner);
}
