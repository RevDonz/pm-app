import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type * as Y from "yjs";

/** Own changes go out in batches of this long (controller ruling: ~200 ms; collab drops awareness beyond 5 a second). */
const FLUSH_MS = 210;
/** A server that says nothing for this long is gone. Own awareness comes back every 15 s, in a hidden tab once a minute. */
const SILENCE_MS = 75_000;

/**
 * Hocuspocus's provider, sending only what the server can use. The stock one sends or queues every change also
 * while it is disconnected or has not shown its token: after half a minute offline that is more messages at once
 * than collab allows (close 4429), and their answers take its count of unsynced changes to 0 too early. None of
 * it is needed: the handshake compares the whole documents. So changes are sent from the moment the server's
 * question ("what do you have that I don't?") is answered; everything before that is in the answer.
 */
export class PageProvider extends HocuspocusProvider {
  /** The socket that has seen our token. */
  private shownOn: unknown = null;
  private answered = false;

  private get webSocket() {
    return this.configuration.websocketProvider.webSocket;
  }

  override async getToken() {
    const socket = this.webSocket;
    const token = await super.getToken();
    if (!socket || this.webSocket !== socket) throw new Error("closed"); // the next socket asks for its own
    this.shownOn = socket;
    return token;
  }

  override permissionDeniedHandler(reason: string) {
    // The provider reports a token it did not get like a refusal by the server; whoever gives the tokens knows.
    if (!reason.startsWith("Failed to get token")) super.permissionDeniedHandler(reason);
  }

  override startSync() {
    if (this.shownOn !== null && this.shownOn === this.webSocket) super.startSync();
  }

  override onMessage(event: MessageEvent) {
    if (isSyncStep1(new Uint8Array(event.data as ArrayBuffer))) this.answered = true;
    super.onMessage(event);
  }

  override documentUpdateHandler(update: Uint8Array, origin: unknown) {
    if (this.answered) super.documentUpdateHandler(update, origin);
  }

  override awarenessUpdateHandler(changes: unknown, origin: unknown) {
    if (this.answered) super.awarenessUpdateHandler(changes, origin); // the handshake brings the state of that moment
  }

  override onClose() {
    this.answered = false;
    this.shownOn = null;
    super.onClose();
  }
}

class PageSocket extends HocuspocusProviderWebsocket {
  /** Ends the socket at once and opens no other, also when its other end is gone and never answers the close. */
  forget() {
    this.disconnect();
    this.cancelWebsocketRetry?.();
    // The library's own way out of a close that does not come (checkConnection).
    if (this.webSocket) this.emit("close", { event: { code: 1000, reason: "" } });
  }
}

/** The message: document name (shorter than 128 bytes), type Sync (0), step 1 (0). */
function isSyncStep1(data: Uint8Array): boolean {
  return data[0] < 128 && data[data[0] + 1] === 0 && data[data[0] + 2] === 0;
}

export interface PageConnection {
  provider: PageProvider;
  /** Opens a socket; one attempt, the caller decides about the next. */
  open(): void;
  close(): void;
  /** When the server last said something (ms); 0: not yet on this socket. */
  lastHeard(): number;
  destroy(): void;
}

export interface PageConnectionOptions {
  url: string;
  name: string;
  document: Y.Doc;
  token: () => Promise<string>;
  onSynced(): void;
  onRefused(reason: string): void;
  onClose(code: number, reason: string): void;
  onStateless(payload: string): void;
  onUnsyncedChanges(count: number): void;
}

/** A provider whose reconnecting is in the hands of the caller. Not connected yet. */
export function pageConnection(o: PageConnectionOptions): PageConnection {
  const socket = new PageSocket({ url: o.url, autoConnect: false, maxAttempts: 1, messageReconnectTimeout: SILENCE_MS });
  const provider = new PageProvider({
    websocketProvider: socket,
    name: o.name,
    document: o.document,
    token: o.token,
    flushDelay: FLUSH_MS,
    onSynced: () => o.onSynced(),
    onAuthenticationFailed: ({ reason }) => o.onRefused(reason),
    onClose: ({ event }) => o.onClose(event.code, event.reason),
    onStateless: ({ payload }) => o.onStateless(payload),
    onUnsyncedChanges: ({ number }) => o.onUnsyncedChanges(number),
  });
  provider.attach();
  return {
    provider,
    open: () => void socket.connect(),
    close: () => socket.forget(),
    lastHeard: () => socket.lastMessageReceived,
    destroy: () => {
      provider.destroy(); // sends what waits in the batch
      socket.forget();
      socket.destroy();
    },
  };
}
