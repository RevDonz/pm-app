// A collab server in memory for the tests of the page editor: it speaks the part of Hocuspocus's protocol that
// the provider uses, in the order the real server does, so the real provider runs against it, also under fake
// timers. collabSession.server.test.ts runs the same client against the real server (collab/).
import * as decoding from "lib0/decoding"; // lib0 comes with yjs
import * as encoding from "lib0/encoding";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { readSyncStep1, readSyncStep2, readUpdate, writeSyncStep1 } from "y-protocols/sync";
import * as Y from "yjs";

const SYNC = 0, AWARENESS = 1, AUTH = 2, STATELESS = 5, CLOSE = 7, SYNC_STATUS = 8;

type Handler = (event: unknown) => void;

export class FakeCollab {
  doc = new Y.Doc();
  awareness = new Awareness(this.doc);
  /** Every socket ever opened, oldest first. */
  sockets: FakeSocket[] = [];
  /** Every token shown. */
  tokens: string[] = [];
  /** No server there: every socket closes 1006 at once. */
  down = false;
  /** Every connect is refused with this code, as the real server does it: the reason first, then the close. */
  refuse: number | null = null;
  readOnly = false;
  /** Updates are not applied; the sender hears `page_full` or `page_busy`. */
  refuseUpdates: "page_full" | "page_busy" | null = null;
  /** A longer message closes 1009. */
  maxMessage = 1024 * 1024;
  /** Accepted changes are confirmed as stored this long after the last one; null: only by save(). */
  savesAfter: number | null = null;
  /** Updates are swallowed without an answer (a connection that is dead without knowing it). */
  deaf = false;
  /** The server's question and its own text arrive this far apart. */
  step2After = 0;
  private pending = false;
  private rev = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.awareness.setLocalState(null);
  }

  /** The client class, for vi.stubGlobal("WebSocket", …). */
  get WebSocket() {
    const server = this; // eslint-disable-line @typescript-eslint/no-this-alias
    return class extends FakeSocket {
      constructor(url: string) {
        super(url, server);
      }
    };
  }

  get open(): FakeSocket[] {
    return this.sockets.filter((s) => s.readyState === 1);
  }

  text(): string {
    return this.doc.getXmlFragment("default").toString();
  }

  broadcast(payload: object) {
    for (const s of this.open) if (s.authed) s.stateless(payload);
  }

  changed() {
    this.pending = true;
    if (this.savesAfter === null) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), this.savesAfter);
  }

  /** Stores what was accepted; tells those who are connected, only when there was something. */
  save() {
    if (!this.pending) return;
    this.pending = false;
    this.broadcast({ type: "saved", content_rev: ++this.rev });
  }

  /** Every socket ends, without a word of why unless a code is given. */
  closeAll(code = 1006, reason = "") {
    for (const s of this.open) s.serverClose(code, reason);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.awareness.destroy();
  }
}

export class FakeSocket {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  authed = false;
  name = "";
  /** Frames received, by type. */
  received: number[] = [];
  private handlers = new Map<string, Set<Handler>>();
  private clients = new Set<number>();

  constructor(
    readonly url: string,
    private readonly server: FakeCollab,
  ) {
    server.sockets.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      if (server.down) return this.serverClose(1006, "");
      this.readyState = 1;
      this.emit("open", {});
    });
  }

  addEventListener(type: string, h: Handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(h);
  }
  removeEventListener(type: string, h: Handler) {
    this.handlers.get(type)?.delete(h);
  }
  private emit(type: string, event: unknown) {
    for (const h of [...(this.handlers.get(type) ?? [])]) h(event);
  }

  private post(type: number, write: (e: encoding.Encoder) => void, delay = 0) {
    const e = encoding.createEncoder();
    encoding.writeVarString(e, this.name);
    encoding.writeVarUint(e, type);
    write(e);
    const data = encoding.toUint8Array(e).slice().buffer;
    setTimeout(() => this.readyState === 1 && this.emit("message", { data }), delay);
  }

  stateless(payload: object) {
    this.post(STATELESS, (e) => encoding.writeVarString(e, JSON.stringify(payload)));
  }

  /** The CLOSE message that Hocuspocus sends before it ends a connection; the socket stays open. */
  sendClose(reason: string) {
    this.post(CLOSE, (e) => encoding.writeVarString(e, reason));
  }

  serverClose(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.gone();
    this.emit("close", { code, reason });
  }

  close() {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    setTimeout(() => this.serverClose(1005, ""));
  }

  private gone() {
    if (this.clients.size === 0) return;
    const ids = [...this.clients];
    this.clients.clear();
    removeAwarenessStates(this.server.awareness, ids, "gone");
    for (const s of this.server.open) if (s.authed) s.tellAwareness(ids);
  }

  send(data: Uint8Array) {
    if (this.readyState !== 1) return;
    const copy = data.slice();
    setTimeout(() => this.receive(copy));
  }

  private receive(data: Uint8Array) {
    const { server } = this;
    if (this.readyState !== 1 || server.deaf) return;
    if (data.byteLength > server.maxMessage) return this.serverClose(1009, "");
    const d = decoding.createDecoder(data);
    this.name = decoding.readVarString(d);
    const type = decoding.readVarUint(d);
    this.received.push(type);
    if (type === AUTH) {
      decoding.readVarUint(d);
      server.tokens.push(decoding.readVarString(d));
      if (server.refuse !== null) {
        const code = server.refuse;
        this.post(AUTH, (e) => {
          encoding.writeVarUint(e, 1);
          encoding.writeVarString(e, String(code));
        });
        setTimeout(() => this.serverClose(code, ""), 1);
        return;
      }
      this.authed = true;
      this.post(AUTH, (e) => {
        encoding.writeVarUint(e, 2);
        encoding.writeVarString(e, server.readOnly ? "readonly" : "read-write");
      });
      if (server.awareness.states.size > 0) this.tellAwareness([...server.awareness.states.keys()]);
      return;
    }
    if (!this.authed) return;
    if (type === AWARENESS) {
      const update = decoding.readVarUint8Array(d);
      const before = new Set(server.awareness.states.keys());
      applyAwarenessUpdate(server.awareness, update, this);
      const ids = new Set([...before, ...server.awareness.states.keys()]);
      for (const id of ids) if (!before.has(id)) this.clients.add(id);
      for (const s of server.open) if (s.authed) s.tellAwareness([...ids]);
      return;
    }
    if (type !== SYNC) return;
    const sub = decoding.readVarUint(d);
    if (sub === 0) {
      // Like Hocuspocus: first its own step 1, then the answer to the client's.
      this.post(SYNC, (e) => writeSyncStep1(e, server.doc));
      this.post(SYNC, (e) => readSyncStep1(d, e, server.doc), server.step2After);
      return;
    }
    const ack = (applied: boolean) => this.post(SYNC_STATUS, (e) => encoding.writeVarInt(e, applied ? 1 : 0));
    if (server.readOnly) {
      const update = decoding.readVarUint8Array(d);
      return ack(sub === 1 && Y.snapshotContainsUpdate(Y.snapshot(server.doc), update));
    }
    if (server.refuseUpdates) return this.stateless({ type: server.refuseUpdates });
    let news: Uint8Array | null = null;
    const listen = (u: Uint8Array) => (news = u);
    server.doc.on("update", listen);
    if (sub === 1) readSyncStep2(d, server.doc, this);
    else readUpdate(d, server.doc, this);
    server.doc.off("update", listen);
    if (news) {
      server.changed();
      for (const s of server.open) {
        if (s.authed) {
          s.post(SYNC, (e) => {
            encoding.writeVarUint(e, 2);
            encoding.writeVarUint8Array(e, news!);
          });
        }
      }
    }
    ack(true);
  }

  private tellAwareness(ids: number[]) {
    const states = this.server.awareness;
    const known = ids.filter((id) => states.meta.has(id));
    this.post(AWARENESS, (e) => encoding.writeVarUint8Array(e, encodeAwarenessUpdate(states, known)));
  }
}

/** A collab token as the api makes it (the MAC is not one: the client cannot check it). `n` tells two apart. */
export function tokenFor(userId: string, n = 0): string {
  return `v1.${btoa(JSON.stringify({ uid: userId, jti: String(n) })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.mac`;
}

/** Adds a paragraph to a page, as typing does (no provider origin). */
export function type(doc: Y.Doc, text: string) {
  const p = new Y.XmlElement("paragraph");
  const t = new Y.XmlText();
  t.insert(0, text);
  p.insert(0, [t]);
  const f = doc.getXmlFragment("default");
  f.insert(f.length, [p]);
}
export const lines = (doc: Y.Doc) => doc.getXmlFragment("default").toArray().map((n) => (n as Y.XmlElement).toArray().map(String).join(""));
