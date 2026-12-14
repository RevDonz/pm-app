import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type { APIRequestContext } from "@playwright/test";
import WebSocket from "ws";
import * as Y from "yjs";
import { ORIGIN } from "./helpers";

/**
 * Where the raw clients connect. Browsers go through Caddy, and so do these by
 * default. COLLAB_WS_URL=ws://127.0.0.1:8783/collab skips Caddy: for a dev
 * Caddy whose running configuration has no /collab route yet.
 */
export const COLLAB_WS_URL = loopback(process.env.COLLAB_WS_URL || "ws://localhost:8780/collab");

/** The clients send collab tokens over plain ws, so the server must be on this machine. */
function loopback(url: string): string {
  const { hostname } = new URL(url);
  if (hostname !== "localhost" && hostname !== "[::1]" && !/^127\.\d+\.\d+\.\d+$/.test(hostname)) {
    throw new Error(`COLLAB_WS_URL must be on this machine (localhost, 127.x.x.x or [::1]), not ${hostname}`);
  }
  return url;
}

export interface CollabToken {
  token: string;
  expires_at: string;
  url: string;
  document: string;
  mode: "write" | "read";
}

/** POST /api/pages/{id}/collab-token with the request's cookies. */
export async function collabToken(request: APIRequestContext, pageId: string): Promise<CollabToken> {
  const res = await request.post(`/api/pages/${pageId}/collab-token`, { headers: { Origin: ORIGIN } });
  // Never the body of a 200: it holds the token.
  if (res.status() !== 200) throw new Error(`collab-token: ${res.status()} ${await res.text()}`);
  return res.json();
}

/** A close of the client's socket, as the server sent it. */
export interface SocketClose {
  code: number;
  reason: string;
}

export interface YClient {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  /** The stateless messages received, oldest first (JSON text). */
  stateless: string[];
  /** Every close of the socket so far. The client reconnects by itself, with a new token. */
  closes: SocketClose[];
  /** Resolves when the document is in sync with the server; rejects on a refusal or after 15 s. */
  synced(): Promise<void>;
  close(): void;
}

/** The outcome of one connection attempt with a given token. */
export interface RawAttempt {
  /** A WebSocket was opened. */
  opened: boolean;
  /** The HTTP status that answered the upgrade instead, if any. */
  httpStatus: number | null;
  /** The reason in the server's "permission denied" message: the decimal close code (P12). */
  refused: string | null;
  /** The close code, when the server closed the socket. */
  closeCode: number | null;
  /** The token was accepted and the document synced. */
  synced: boolean;
}

/** `ws` as a browser would connect: with this Origin. */
function socketClass(origin: string, seen?: { opened(): void; failed(message: string): void }): typeof WebSocket {
  return class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { origin });
      // Always listened to: closing a client that is still connecting emits an
      // error after the provider has removed its own listeners.
      this.on("error", (err) => seen?.failed(err.message));
      this.on("open", () => seen?.opened());
    }
  } as unknown as typeof WebSocket;
}

/**
 * A Yjs client without a browser or editor: it fetches a collab token with the
 * request's cookies and edits the page through collab. Like the web, it
 * reconnects by itself and asks for a new token every time.
 */
export async function openYClient(request: APIRequestContext, pageId: string): Promise<YClient> {
  // The first token is fetched here, so a refusal of the api is this call's error.
  let first: CollabToken | null = await collabToken(request, pageId);
  const doc = new Y.Doc();
  const stateless: string[] = [];
  const closes: SocketClose[] = [];
  let refused = "";
  let socketError = "";
  const socket = new HocuspocusProviderWebsocket({
    url: COLLAB_WS_URL,
    WebSocketPolyfill: socketClass(ORIGIN, {
      opened: () => {
        socketError = "";
      },
      failed: (message) => {
        socketError = message;
      },
    }),
    delay: 500,
    minDelay: 500,
    maxDelay: 4_000,
    // This client shows no `user` in awareness, so collab passes none of it back and an idle socket hears
    // nothing. The library would hang up after 30 s and hide whether the server closes it (re-check: 65 s).
    messageReconnectTimeout: 150_000,
  });
  socket.on("close", ({ event }: { event: SocketClose }) => closes.push({ code: event.code, reason: String(event.reason ?? "") }));
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: first.document,
    document: doc,
    token: async () => {
      const t = first ?? (await collabToken(request, pageId));
      first = null;
      return t.token;
    },
    onAuthenticated: () => {
      refused = "";
    },
    onAuthenticationFailed: ({ reason }) => {
      refused = reason;
    },
    onStateless: ({ payload }) => {
      stateless.push(payload);
    },
  });
  provider.attach();
  return {
    doc,
    provider,
    stateless,
    closes,
    async synced() {
      const end = Date.now() + 15_000;
      while (!provider.synced) {
        if (refused) throw new Error(`collab refused the connection: ${refused}`);
        if (Date.now() > end) throw new Error(`not synced with ${COLLAB_WS_URL} after 15 s: ${socketError || "no socket error"}, closes ${JSON.stringify(closes)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    close() {
      provider.destroy();
      socket.destroy();
    },
  };
}

/**
 * One connection attempt with exactly this token and document name (refusal
 * tests). Resolves with what happened, once it is clear, and hangs up.
 */
export async function openYClientRaw(token: string, document: string, origin: string = ORIGIN): Promise<RawAttempt> {
  const out: RawAttempt = { opened: false, httpStatus: null, refused: null, closeCode: null, synced: false };
  let failure = "";
  const socket = new HocuspocusProviderWebsocket({
    url: COLLAB_WS_URL,
    WebSocketPolyfill: socketClass(origin, {
      opened: () => {
        out.opened = true;
      },
      failed: (message) => {
        failure = message;
        const status = /Unexpected server response: (\d{3})/.exec(message);
        if (status) out.httpStatus = Number(status[1]);
      },
    }),
    maxAttempts: 1,
  });
  socket.on("close", ({ event }: { event: SocketClose }) => {
    if (out.opened) out.closeCode ??= event.code;
  });
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: document,
    document: new Y.Doc(),
    token,
    onSynced: () => {
      out.synced = true;
    },
    onAuthenticationFailed: ({ reason }) => {
      out.refused ??= reason;
    },
  });
  provider.attach();
  try {
    const end = Date.now() + 15_000;
    while (!out.synced && out.refused === null && out.closeCode === null && !failure) {
      if (Date.now() > end) throw new Error("no outcome after 15 s");
      await new Promise((r) => setTimeout(r, 20));
    }
    // Some refusals are followed by the close with the same code.
    if (out.refused !== null) {
      for (let i = 0; i < 50 && out.closeCode === null; i++) await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    provider.destroy();
    socket.destroy();
  }
  if (failure && out.httpStatus === null) throw new Error(`no answer from ${COLLAB_WS_URL}: ${failure}`);
  return out;
}

/** Types a paragraph at the end of the page, as the editor would (Yjs fragment "default"). */
export function typeParagraph(doc: Y.Doc, text: string): void {
  doc.transact(() => {
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText(text)]);
    const page = doc.getXmlFragment("default");
    page.insert(page.length, [p]);
  });
}

/** The text of every paragraph in the document, in order. */
export function paragraphs(doc: Y.Doc): string[] {
  return doc
    .getXmlFragment("default")
    .toArray()
    .map((n) => (n instanceof Y.XmlElement ? n.toArray().join("") : String(n)));
}
