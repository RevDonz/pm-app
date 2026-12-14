// One open page: its Yjs document, its connection to the collab server, and what is known about the text in it
// (stored or not). No React: useCollabPage shows it. The two rules it exists for (spec §5.6.9, G21):
//   - nothing that was typed is lost while this tab lives: not by a dropped connection, a restarted server, a
//     session that ended, or another screen in this tab. It is kept until the server has stored it; where that
//     cannot happen, until its owner has copied it or logs out;
//   - "Tersimpan" is only said when the server has stored everything that was typed here.
// And what was typed only ever leaves on a token of the person who typed it (ownToken).
//
// Nothing from REST ever goes into `doc`: the same text typed by two authors would be there twice.

import * as Y from "yjs";
import { ApiError, apiFetch } from "@/lib/api";
import {
  afterAccessCheck,
  authFailureAction,
  authFailureCode,
  closeAction,
  CONNECT_GRACE_MS,
  DISCONNECTED_WARN_MS,
  NO_FLAGS,
  statelessAction,
  tokenUserId,
  unsyncedAfter,
  type CloseAction,
  type CollabInput,
  type EditorFlags,
} from "@/lib/collab";
import { fetchCollabToken, fetchPage } from "@/lib/pages";
import { unsentPages, type KeptPage } from "@/lib/unsentPages";
import { pageConnection, PageProvider, type PageConnection } from "./pageProvider";
import { sameContent } from "./sameContent";

const BACKOFF_FIRST_MS = 500;
const BACKOFF_MAX_MS = 4_000;
/** In sync for this long: the next drop starts with a short wait again. */
const STABLE_MS = 10_000;
/** A socket that is not in sync by then (token, check and load included) is given up. */
const HANDSHAKE_MS = 15_000;
/** The answer to a change we sent; a connection without it is dead. */
const ACK_MS = 10_000;
/** After waking up, a connection that last said something longer ago than this is not trusted. */
const WAKE_MS = 20_000;
/** page_busy: collab measures the page once a second. */
const BUSY_RETRY_MS = 1_200;
/** collab stores within 2–10 s and then says so. No word by then: look at the stored page. */
const CONFIRM_MS = 12_000;
const CONFIRM_MAX_MS = 60_000;
/** Reader with changes of their own: how long collab may take to say whether it has them. */
const STRANDED_MS = 2_000;
/** The token that brought the address is used for the first connect, if that comes soon (it lives 60 s). */
const TOKEN_FRESH_MS = 30_000;
/** Leaving the page: sending the last letters takes less than this, else the person is told. */
const UNSENT_MS = 1_500;
/** A document made for a screen that never came. */
const UNUSED_MS = 5_000;

/** The page is over for this tab. `own`: deleted from this very tab, which is about to leave it. */
export type PageEnd = { kind: "deleted"; actorUserId?: string; own?: boolean } | { kind: "revoked" } | { kind: "gone" };

export interface CollabSnapshot {
  input: CollabInput;
  ended: PageEnd | null;
  provider: PageProvider | null;
}

export type KeptText = Pick<CollabSession, "doc" | "ownerHere" | "copied">;

export interface SessionUse {
  /** The screen has gone, and text that was typed there has not reached the server. `stuck`: nor will it by itself. */
  onUnsent(stuck: boolean): void;
  /**
   * The screen has gone, and the connection ends with text that is not known to be stored. Offer the copy, to
   * its owner (kept.ownerHere); the returned function takes the offer away again.
   */
  onLost?(kept: KeptText): () => void;
  /** Was the page deleted from this tab just now? */
  deletedHere?(): boolean;
}

type TimerName = "retry" | "handshake" | "stable" | "ack" | "confirm" | "look" | "unsent" | "unused";

export class CollabSession implements KeptPage {
  readonly doc = new Y.Doc();
  private connection: PageConnection | null = null;
  private firstToken: { token: string; at: number } | null = null;
  private running = false;
  private uses = 0;
  private use: SessionUse | null = null;
  /** Aborts the requests of this run. */
  private abort = new AbortController();
  private timers = new Map<TimerName, ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();
  /** onUnsent was called for this absence. */
  private warned = false;
  /** Takes away what onLost showed. */
  private notice: (() => void) | null = null;
  private dropped = false;

  private attempt = 0;
  /** Counts connects and questions; an answer to an older one is ignored. */
  private turn = 0;
  /** This connect has come to its end: the reason and the close of one refusal are handled once. */
  private settled = true;

  private openedAt: number | null = null;
  private syncedOnce = false;
  private inSync = false;
  private syncedAt = 0;
  private lostAt = 0;
  private online = true;
  /** Typed here and not known to be stored. */
  private unsynced = false;
  private edits = 0;
  private confirmWait = CONFIRM_MS;
  private lastCount = 0;
  private mode: "write" | "read" = "write";
  private collabDisabled = false;
  private busy = false;
  private sessionEnded = false;
  private flags: EditorFlags = NO_FLAGS;
  private ended: PageEnd | null = null;
  private snapshot: CollabSnapshot;

  constructor(
    readonly pageId: string,
    readonly userId: string,
    /** Not in unsentPages (a test's second client). */
    private readonly alone = false,
  ) {
    this.snapshot = this.look();
    this.doc.on("update", this.onUpdate);
  }

  // --- for the screen

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getSnapshot = (): CollabSnapshot => this.snapshot;

  /** A screen shows this page until the returned function is called. */
  retain(use: SessionUse): () => void {
    this.uses++;
    this.use = use;
    this.warned = false;
    this.withdraw(); // the text is on a screen again
    this.clear("unsent");
    this.clear("unused");
    if (this.running) {
      const { awareness } = this.connection?.provider ?? {};
      if (awareness?.getLocalState() === null) awareness.setLocalState({}); // back on a page that was still sending
    } else this.start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.uses === 0) this.leave();
    };
  }

  /** page.deleted of the project's event log. It may come before, after or without collab's own 4410. */
  pageDeleted(actorUserId: string | undefined, own = false): void {
    if (this.ended?.kind === "deleted" && this.ended.actorUserId) return;
    this.end({ kind: "deleted", ...(actorUserId && { actorUserId }), ...((own || (this.ended as { own?: boolean } | null)?.own) && { own: true }) });
  }

  /** The project no longer lets this person in. */
  accessLost(): void {
    if (this.ended?.kind !== "deleted") this.end({ kind: "revoked" });
  }

  /** The project's list does not hold this page: ask, and end only on a 404. The project itself is open, so it is gone. */
  async pageMissing(): Promise<void> {
    const status = await this.askPage();
    if (status === 404 && (this.ended === null || this.ended.kind === "revoked")) this.end({ kind: "gone" });
  }

  drop(): void {
    this.dropped = true;
    this.withdraw();
    this.stop();
    unsentPages.remove(this);
    this.unsynced = false;
    this.changed();
  }

  /** May the kept text go to whoever is at this tab now? Not once it was dropped, or someone else is signed in. */
  async ownerHere(): Promise<boolean> {
    try {
      const { user } = await apiFetch<{ user: { id: string } }>("/api/me");
      return !this.dropped && user.id === this.userId;
    } catch {
      return !this.dropped; // signed out or offline: nobody else has signed in
    }
  }

  /** Its owner has the text now. Where it can still be stored (after signing in again) it stays for that. */
  copied(): void {
    if (this.ended) this.drop();
  }

  private withdraw(): void {
    this.notice?.();
    this.notice = null;
  }

  // --- life

  private start(): void {
    this.running = true;
    if (!this.alone) unsentPages.put(this); // again, when development mounts everything twice
    this.abort = new AbortController();
    this.sessionEnded = false;
    this.openedAt = Date.now();
    this.lostAt = this.openedAt;
    this.online = navigator.onLine !== false;
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("pagehide", this.onPageHide, true); // before the provider's
    window.addEventListener("pageshow", this.onPageShow);
    document.addEventListener("visibilitychange", this.onVisible);
    this.changed();
    void this.connect();
  }

  /** The last screen has gone. The connection stays until the server has stored what was typed. */
  private leave(): void {
    if (!this.running || !this.unsynced) return this.finish();
    this.after("unsent", UNSENT_MS, () => this.warnAway()); // first: flushing calls changed()
    const provider = this.connection?.provider;
    provider?.awareness?.setLocalState(null);
    provider?.flushPendingUpdates();
    this.changed();
  }

  /** Nobody looks, and what was typed has not arrived or the server cannot store it. A save that only takes its time is no news. */
  private warnAway(): void {
    if (!this.running || this.uses > 0 || this.warned || this.timers.has("unsent")) return;
    if (!this.undelivered() && !this.flags.failing && !this.flags.rejected) return;
    this.warned = true;
    this.use?.onUnsent(this.halted() || this.flags.full || this.flags.rejected || this.mode === "read");
  }

  /**
   * The end of this connection. Text that is not known to be stored keeps the document: a later sign-in can still
   * send it, or its owner copies it.
   */
  private finish(): void {
    if (this.running) this.stop();
    if (!this.unsynced) unsentPages.remove(this);
    else if (!this.dropped) {
      if (this.ended && !this.alone) unsentPages.strand(this);
      this.notice ??= this.use?.onLost?.(this) ?? null;
    }
    this.changed();
  }

  private stop(): void {
    this.running = false;
    this.turn++;
    this.settled = true;
    this.abort.abort();
    for (const name of [...this.timers.keys()]) this.clear(name);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("pagehide", this.onPageHide, true);
    window.removeEventListener("pageshow", this.onPageShow);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.connection?.destroy();
    this.connection = null;
    this.firstToken = null;
    this.inSync = false;
    this.attempt = 0;
  }

  /** Typed here, and the server has not confirmed that it has it. */
  private undelivered(): boolean {
    return this.unsynced && (!this.inSync || (this.connection?.provider.unsyncedChanges ?? 1) > 0);
  }

  private end(ended: PageEnd): void {
    // Deleted from this very tab, and collab has all of it: that was this person's choice, nothing to keep.
    if (ended.kind === "deleted" && ended.own && !this.undelivered()) this.unsynced = false;
    this.ended = ended;
    this.disconnect();
    this.changed();
  }

  // --- connecting

  private async connect(): Promise<void> {
    this.clear("retry");
    if (!this.running || this.halted()) return;
    const turn = ++this.turn;
    if (!this.connection) {
      let t: Awaited<ReturnType<typeof fetchCollabToken>>;
      try {
        t = await this.ownToken();
      } catch (err) {
        if (turn === this.turn) this.tokenFailed(err);
        return;
      }
      if (turn !== this.turn) return;
      this.mode = t.mode;
      this.firstToken = { token: t.token, at: Date.now() };
      const url = new URL(t.url, window.location.href);
      url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
      this.connection = pageConnection({
        url: url.href,
        name: t.document,
        document: this.doc,
        token: () => this.token(),
        onSynced: () => this.onSynced(),
        onRefused: (reason) => this.onClosed(authFailureAction(reason), authFailureCode(reason) ?? 4401),
        onClose: (code, reason) => this.onClosed(closeAction(code, reason), code),
        onStateless: (payload) => this.onStateless(payload),
        onUnsyncedChanges: (n) => this.onCount(n),
      });
    }
    this.settled = false;
    this.after("handshake", HANDSHAKE_MS, () => this.reconnect());
    this.connection.open();
    this.changed();
  }

  /**
   * A token for the person whose document this is, or none. It is made for whoever the browser's cookie names
   * now, which after a sign-in from another tab (or a logout and a sign-in) is someone else, and collab would take
   * the text as theirs. So that counts as the end of the session: the text stays here, for its owner.
   */
  private async ownToken() {
    const t = await fetchCollabToken(this.pageId, this.abort.signal);
    if (tokenUserId(t.token) !== this.userId) throw new ApiError(401, "unauthenticated", "Sesi Anda berakhir.");
    return t;
  }

  /** For every socket a new token: it is valid once, for a minute. */
  private async token(): Promise<string> {
    const first = this.firstToken;
    this.firstToken = null;
    if (first && Date.now() - first.at < TOKEN_FRESH_MS) return first.token;
    const turn = this.turn;
    try {
      const t = await this.ownToken();
      if (turn === this.turn) this.mode = t.mode;
      return t.token;
    } catch (err) {
      if (turn === this.turn) this.tokenFailed(err);
      throw err;
    }
  }

  private tokenFailed(err: unknown): void {
    const { status, code } = err instanceof ApiError ? err : { status: 0, code: "" };
    if (status === 401) return this.endSession();
    if (status === 503 && code === "collab_disabled") {
      this.collabDisabled = true;
      this.disconnect();
      return this.changed();
    }
    if (status === 404) return this.end({ kind: "gone" });
    this.reconnect();
  }

  private endSession(): void {
    this.sessionEnded = true;
    this.disconnect();
    this.changed();
  }

  /** States in which another connect would change nothing. */
  private halted(): boolean {
    return this.ended !== null || this.sessionEnded || this.collabDisabled || this.flags.tooLarge || this.flags.schema || this.flags.refused;
  }

  /** Ends the connection; nothing opens another one until connect(). */
  private disconnect(): void {
    this.turn++;
    this.settled = true;
    for (const name of ["retry", "handshake", "stable", "ack", "confirm"] as const) this.clear(name);
    if (this.inSync) this.lostAt = Date.now();
    this.inSync = false;
    this.connection?.close();
  }

  private reconnect(wait = this.backoff()): void {
    this.disconnect();
    if (this.running && !this.halted()) this.after("retry", wait, () => void this.connect());
    this.changed();
  }

  private backoff(): number {
    const ms = Math.min(BACKOFF_FIRST_MS * 2 ** this.attempt++, BACKOFF_MAX_MS);
    return ms * (0.75 + 0.25 * Math.random()); // everybody lost the same server
  }

  private onClosed(action: CloseAction, code: number): void {
    if (this.settled) return;
    this.settled = true;
    switch (action.kind) {
      case "deleted":
        return this.pageDeleted(action.actorUserId, action.actorUserId === this.userId && this.use?.deletedHere?.());
      case "too-large":
      case "schema":
      case "refused":
        this.flags = { ...this.flags, [action.kind === "too-large" ? "tooLarge" : action.kind]: true };
        this.disconnect();
        return this.changed();
      case "check-access":
        this.disconnect();
        this.changed();
        return void this.checkAccess(code);
      case "busy":
        this.busy = true;
        return this.reconnect();
      default:
        return this.reconnect();
    }
  }

  private async checkAccess(code: number): Promise<void> {
    const turn = this.turn;
    const answer = await this.askPage();
    if (turn !== this.turn || answer === null) return;
    const next = afterAccessCheck(code, typeof answer === "number" ? { status: answer } : { status: 200, mode: answer.mode });
    switch (next.kind) {
      case "revoked":
      case "gone":
        return this.end({ kind: next.kind });
      case "session-ended":
        return this.endSession();
      case "retry":
        return this.after("retry", this.backoff(), () => void this.checkAccess(code));
      case "reconnect":
        this.mode = next.mode;
        return this.reconnect();
    }
  }

  /** GET /api/pages/{id}: the page, the status of the error (0: no answer), or null after leaving. */
  private async askPage() {
    const { signal } = this.abort;
    try {
      const page = await fetchPage(this.pageId, signal);
      return signal.aborted ? null : page;
    } catch (err) {
      if (signal.aborted) return null;
      return err instanceof ApiError ? err.status : 0;
    }
  }

  // --- connected

  private onSynced(): void {
    if (this.settled) return;
    this.clear("handshake");
    this.inSync = true;
    this.syncedOnce = true;
    this.syncedAt = Date.now();
    this.busy = false;
    // The handshake offers everything again: a page that is still full says so again.
    if (this.flags.full) this.flags = { ...this.flags, full: false };
    this.after("stable", STABLE_MS, () => {
      this.attempt = 0;
    });
    this.lastCount = this.connection!.provider.unsyncedChanges;
    this.watchAnswers();
    this.confirmWait = CONFIRM_MS;
    this.expectSaved();
    this.changed();
  }

  private onUpdate = (_update: Uint8Array, origin: unknown): void => {
    if (origin instanceof PageProvider) return; // others' text, and what pageGuard removes
    this.edits++;
    this.unsynced = unsyncedAfter(this.unsynced, { type: "edit" });
    this.confirmWait = CONFIRM_MS;
    this.expectSaved();
    this.changed();
  };

  private onCount(count: number): void {
    const answered = count < this.lastCount;
    this.lastCount = count;
    if (answered) this.clear("ack");
    this.watchAnswers();
    if (answered) this.changed();
  }

  /** Changes of which the server says nothing: the socket is dead, though the browser does not know it. */
  private watchAnswers(): void {
    const waits = () => this.inSync && this.lastCount > 0 && this.mode === "write" && !this.flags.full;
    if (waits() && !this.timers.has("ack")) this.after("ack", ACK_MS, () => waits() && this.reconnect());
  }

  private onStateless(payload: string): void {
    if (this.settled) return;
    const said = statelessAction(payload);
    switch (said?.kind) {
      case "saved":
        this.busy = false;
        this.saved(unsyncedAfter(this.unsynced, { type: "saved", providerUnsynced: this.connection!.provider.unsyncedChanges }));
        break;
      case "failing":
      case "rejected":
      case "full":
        this.flags = { ...this.flags, [said.kind]: true };
        break;
      case "busy":
        this.busy = true;
        return this.reconnect(BUSY_RETRY_MS);
    }
    this.changed();
  }

  private saved(unsynced: boolean): void {
    this.unsynced = unsynced;
    if (unsynced) return;
    this.clear("confirm");
    this.flags = { ...this.flags, failing: false, rejected: false };
  }

  /**
   * collab says "saved" once, to whoever is connected at that moment. Someone who was not (the connection broke,
   * collab restarted) would read "Menyimpan…" until their next change, so the stored page itself is compared.
   */
  private expectSaved(): void {
    this.clear("confirm");
    if (!this.unsynced || !this.inSync) return;
    this.after("confirm", this.confirmWait, async () => {
      const { turn, edits } = this;
      const unchanged = () => turn === this.turn && edits === this.edits && !this.undelivered();
      if (unchanged()) {
        const answer = await this.askPage();
        if (!unchanged()) return;
        if (typeof answer === "object" && answer !== null && sameContent(this.doc, answer.content)) this.saved(false);
      }
      this.confirmWait = Math.min(this.confirmWait * 2, CONFIRM_MAX_MS);
      this.expectSaved();
      this.changed();
    });
  }

  // --- the browser

  private onOnline = (): void => {
    this.online = true;
    this.changed();
    this.again();
  };
  private onOffline = (): void => {
    this.online = false;
    this.changed();
  };
  private onVisible = (): void => {
    if (document.visibilityState !== "visible") return;
    if (!this.inSync || Date.now() - (this.connection?.lastHeard() ?? 0) > WAKE_MS) this.again();
  };
  /** Into the back/forward cache, perhaps: the provider takes us off the page. */
  private onPageHide = (): void => {
    this.hiddenAs = this.connection?.provider.awareness?.getLocalState() ?? null;
  };
  private onPageShow = (e: PageTransitionEvent): void => {
    if (!e.persisted) return;
    if (this.hiddenAs) this.connection?.provider.awareness?.setLocalState(this.hiddenAs);
    this.again();
  };
  private hiddenAs: Record<string, unknown> | null = null;

  /** Connects now, whatever the state of the old connection. */
  private again(): void {
    if (!this.running || this.halted()) return;
    // The question about access, or the first token, is under way: its answer comes first.
    if (!this.inSync && !this.timers.has("retry") && this.settled) return;
    this.attempt = 0;
    this.disconnect();
    void this.connect();
  }

  private beforeUnload = (e: BeforeUnloadEvent): void => {
    e.preventDefault();
    e.returnValue = "";
  };
  private guarding = false;

  // --- what the screen sees

  private look(): CollabSnapshot {
    const now = Date.now();
    const sinceOpen = this.openedAt === null ? 0 : now - this.openedAt;
    const outOfSync = this.inSync || !this.syncedOnce ? 0 : now - this.lostAt;
    // A reader's own text, typed before they became one: collab either has it, or it will never be stored.
    const stranded = this.collabDisabled || (this.inSync ? this.undelivered() && now - this.syncedAt >= STRANDED_MS : outOfSync > DISCONNECTED_WARN_MS);
    const write = this.mode === "write" && !this.collabDisabled;
    return {
      input: {
        opened: this.openedAt !== null,
        syncedOnce: this.syncedOnce,
        // Only whether a limit has passed: the screen need not hear of every millisecond.
        msSinceOpen: sinceOpen > CONNECT_GRACE_MS ? CONNECT_GRACE_MS + 1 : 0,
        inSync: this.inSync,
        msOutOfSync: outOfSync > DISCONNECTED_WARN_MS ? DISCONNECTED_WARN_MS + 1 : 0,
        online: this.online,
        unsynced: this.unsynced && (write || stranded),
        mode: this.mode,
        collabDisabled: this.collabDisabled,
        busy: this.busy,
        sessionEnded: this.sessionEnded,
        flags: this.flags,
      },
      ended: this.ended,
      provider: this.connection?.provider ?? null,
    };
  }

  private changed(): void {
    if (this.unsynced !== this.guarding) {
      this.guarding = this.unsynced;
      if (this.guarding) window.addEventListener("beforeunload", this.beforeUnload);
      else window.removeEventListener("beforeunload", this.beforeUnload);
    }
    const next = this.look();
    const { input: a } = next;
    const { input: b } = this.snapshot;
    const same = next.ended === this.snapshot.ended && next.provider === this.snapshot.provider && (Object.keys(a) as (keyof CollabInput)[]).every((k) => a[k] === b[k]);
    if (!same) {
      this.snapshot = next;
      for (const l of [...this.listeners]) l();
    }
    if (this.running) this.lookAgain();
    // Left, and everything is stored (or never will be): the end.
    if (this.running && this.uses === 0 && (this.ended || this.sessionEnded || !this.unsynced)) this.finish();
    else this.warnAway();
  }

  /** The state also changes by time alone. */
  private lookAgain(): void {
    const now = Date.now();
    const at = [
      !this.syncedOnce && this.openedAt !== null ? this.openedAt + CONNECT_GRACE_MS + 1 : 0,
      this.syncedOnce && !this.inSync ? this.lostAt + DISCONNECTED_WARN_MS + 1 : 0,
      this.inSync && this.unsynced && this.mode === "read" ? this.syncedAt + STRANDED_MS : 0,
    ].filter((t) => t > now);
    this.clear("look");
    if (at.length > 0) this.after("look", Math.min(...at) - now, () => this.changed());
  }

  private after(name: TimerName, ms: number, run: () => void): void {
    this.clear(name);
    this.timers.set(
      name,
      setTimeout(() => {
        this.timers.delete(name);
        run();
      }, ms),
    );
  }
  private clear(name: TimerName): void {
    const t = this.timers.get(name);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(name);
  }

  /** Until a screen retains it; React may throw a render away. */
  forgetUnlessUsed(): void {
    this.after("unused", UNUSED_MS, () => unsentPages.remove(this));
  }
}

/** The document of a page for this person: the one that is still sending, or a new one. `alone`: for tests, a second client in the same tab. */
export function pageSession(pageId: string, userId: string, { alone = false } = {}): CollabSession {
  const kept = alone ? undefined : unsentPages.get(pageId, userId);
  if (kept) return kept as CollabSession;
  const session = new CollabSession(pageId, userId, alone);
  if (!alone) {
    unsentPages.put(session);
    session.forgetUnlessUsed();
  }
  return session;
}
