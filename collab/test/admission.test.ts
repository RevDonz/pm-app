import http from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { clientIp, parseCidrs } from "../src/clientip.js";
import { log } from "../src/log.js";
import {
  BASE_URL,
  captureLogs,
  claims,
  connectProvider,
  makeToken,
  startCollab,
  waitFor,
  sleep,
  type Running,
  type TestProvider,
} from "./helpers.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function running(...args: Parameters<typeof startCollab>): Promise<Running> {
  const r = await startCollab(...args);
  cleanups.push(() => r.collab.shutdown());
  return r;
}

function provider(o: Parameters<typeof connectProvider>[0]): TestProvider {
  const p = connectProvider(o);
  cleanups.push(() => p.destroy());
  return p;
}

/** Sends a raw WebSocket upgrade; resolves with the HTTP status (101 when upgraded). */
function rawUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
        ...headers,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

/** Opens a `ws` client; resolves "open", the HTTP status of a refused upgrade, or "error". */
function wsAttempt(url: string, origin?: string): Promise<"open" | "error" | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, origin === undefined ? {} : { origin });
    ws.on("open", () => {
      ws.close();
      resolve("open");
    });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("error", () => resolve("error")); // after unexpected-response this is a no-op
  });
}

describe("admission", () => {
  test("upgrade with a foreign Origin or without Origin → HTTP 403, no WebSocket", async () => {
    const { port, url } = await running();
    expect(await wsAttempt(url, "https://evil.example")).toBe(403);
    expect(await wsAttempt(url, "http://localhost:8780.evil.example")).toBe(403);
    expect(await wsAttempt(url, "http://LOCALHOST:8780/")).toBe(403); // not the serialised origin
    expect(await wsAttempt(url, "null")).toBe(403);
    expect(await wsAttempt(url)).toBe(403); // `ws` sends no Origin unless asked
    expect(await rawUpgrade(port, "/collab")).toBe(403);
    expect(await rawUpgrade(port, "/collab", { Origin: "https://evil.example" })).toBe(403);
    // The control: the configured origin upgrades.
    expect(await wsAttempt(url, BASE_URL)).toBe("open");
    expect(await rawUpgrade(port, "/collab", { Origin: BASE_URL })).toBe(101);
  });

  test("upgrade on a path other than /collab → 404", async () => {
    const { port } = await running();
    for (const path of ["/", "/collab/", "/collab/x", "/collabx", "/Collab", "/api/collab", "//collab"]) {
      expect(await rawUpgrade(port, path, { Origin: BASE_URL }), path).toBe(404);
    }
    expect(await rawUpgrade(port, "/collab?x=1", { Origin: BASE_URL })).toBe(101);
    // Plain HTTP on the WebSocket port is 404 too.
    const status = await new Promise<number>((resolve) => {
      http.get({ host: "127.0.0.1", port, path: "/collab" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
    });
    expect(status).toBe(404);
  });

  test("a read-mode connection's update is not applied to the document", async () => {
    const r = await running();
    const now = Date.now();
    const writer = claims(now, { m: "w" });
    const name = `page:${writer.pid}`;
    const reader = claims(now, { m: "r", pid: writer.pid, prj: writer.prj });

    const w = provider({ url: r.url, name, token: makeToken(writer, r.cfg.collabTokenSecret) });
    expect(await w.outcome).toBe("synced");
    const rd = provider({ url: r.url, name, token: makeToken(reader, r.cfg.collabTokenSecret) });
    expect(await rd.outcome).toBe("synced");

    const serverDoc = () => r.collab.hocuspocus.documents.get(name);
    const ctx = [...(serverDoc()?.getConnections() ?? [])].map((c) => ({ ro: c.readOnly, ctx: c.context }));
    expect(ctx).toHaveLength(2);
    expect(ctx).toContainEqual({
      ro: true,
      ctx: { userId: reader.uid, sessionId: reader.sid, projectId: reader.prj, pageId: reader.pid, mode: "read" },
    });
    expect(ctx).toContainEqual({
      ro: false,
      ctx: { userId: writer.uid, sessionId: writer.sid, projectId: writer.prj, pageId: writer.pid, mode: "write" },
    });

    // The writer's change reaches the server and the reader.
    w.doc.getText("t").insert(0, "from-writer");
    await waitFor(() => serverDoc()?.getText("t").toString() === "from-writer");
    await waitFor(() => rd.doc.getText("t").toString() === "from-writer");

    // The reader's change is never applied, and never reaches the writer.
    rd.doc.getText("t").insert(0, "from-reader ");
    await sleep(300);
    expect(serverDoc()?.getText("t").toString()).toBe("from-writer");
    expect(w.doc.getText("t").toString()).toBe("from-writer");
  });

  test("a refused token never opens the document (close reason 4401)", async () => {
    const r = await running();
    const c = claims(Date.now());
    const otherPage = claims(Date.now()).pid;
    const p = provider({ url: r.url, name: `page:${otherPage}`, token: makeToken(c, r.cfg.collabTokenSecret) });
    expect(await p.outcome).toEqual({ failed: "4401" });
    expect(r.collab.hocuspocus.documents.size).toBe(0);

    // A replay of an accepted token is refused the same way.
    const ok = claims(Date.now());
    const token = makeToken(ok, r.cfg.collabTokenSecret);
    const first = provider({ url: r.url, name: `page:${ok.pid}`, token });
    expect(await first.outcome).toBe("synced");
    const again = provider({ url: r.url, name: `page:${ok.pid}`, token });
    expect(await again.outcome).toEqual({ failed: "4401" });
  });

  test("shutdown closes live connections and stops the listener", async () => {
    const r = await startCollab();
    const c = claims(Date.now());
    const p = provider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
    expect(await p.outcome).toBe("synced");
    const closed = new Promise<number>((resolve) => p.provider.on("close", ({ event }: { event: { code: number } }) => resolve(event.code)));
    const started = Date.now();
    await r.collab.shutdown();
    await r.collab.shutdown(); // idempotent
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(typeof (await closed)).toBe("number"); // Hocuspocus's per-document CLOSE (1000), then 1001
    expect(r.collab.hocuspocus.getConnectionsCount()).toBe(0);
    expect(await wsAttempt(r.url, BASE_URL)).toBe("error"); // the listener is gone
  });

  test("clientIp takes the right-most X-Forwarded-For entry outside TRUSTED_PROXIES", () => {
    const trusted = parseCidrs("127.0.0.1/32,::1/128,172.16.0.0/12");
    const req = (peer: string | undefined, xff?: string | string[]) => {
      const socket = new Socket();
      Object.defineProperty(socket, "remoteAddress", { value: peer });
      const r = new http.IncomingMessage(socket);
      if (xff !== undefined) r.headers["x-forwarded-for"] = Array.isArray(xff) ? xff.join(", ") : xff;
      return r;
    };
    // From a trusted proxy: the right-most untrusted hop.
    expect(clientIp(req("172.30.82.2", "203.0.113.9, 198.51.100.7, 172.30.82.5"), trusted)).toBe("198.51.100.7");
    expect(clientIp(req("127.0.0.1", "203.0.113.9"), trusted)).toBe("203.0.113.9");
    expect(clientIp(req("::ffff:127.0.0.1", "::ffff:203.0.113.9"), trusted)).toBe("203.0.113.9");
    expect(clientIp(req("::1", "2001:DB8:0:0:0:0:0:1"), trusted)).toBe("2001:db8::1");
    expect(clientIp(req("127.0.0.1", ["203.0.113.9", "198.51.100.7"]), trusted)).toBe("198.51.100.7");
    // Every hop trusted, or no header: the socket address.
    expect(clientIp(req("127.0.0.1", "172.16.0.1, 127.0.0.1"), trusted)).toBe("127.0.0.1");
    expect(clientIp(req("127.0.0.1"), trusted)).toBe("127.0.0.1");
    // An unparsable hop is never trusted past: the socket address.
    expect(clientIp(req("127.0.0.1", "203.0.113.9, garbage"), trusted)).toBe("127.0.0.1");
    // From an untrusted peer the header is ignored entirely (no spoofing).
    expect(clientIp(req("198.51.100.1", "203.0.113.9"), trusted)).toBe("198.51.100.1");
    expect(clientIp(req("::ffff:198.51.100.1", "203.0.113.9"), trusted)).toBe("198.51.100.1");
    expect(clientIp(req(undefined, "203.0.113.9"), trusted)).toBe("");
    // IPv6 prefixes.
    const v6 = parseCidrs("fd00::/8");
    expect(clientIp(req("fd12::1", "2001:db8::5, fdff::9"), v6)).toBe("2001:db8::5");
  });

  test("log lines never contain the token, document content or a query string", async () => {
    const logs = captureLogs();
    cleanups.push(() => logs.restore());
    const consoleLines: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      const spy = vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        consoleLines.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : String(x))).join(" "));
      });
      cleanups.push(() => spy.mockRestore());
    }

    // The type refuses the forbidden field names at the call site …
    // @ts-expect-error token is not a SafeFields key
    log.info("x", { token: "t" });
    // @ts-expect-error content is not a SafeFields key
    log.warn("x", { content: "c" });
    // @ts-expect-error state is not a SafeFields key
    log.error("x", { state: "s" });
    // @ts-expect-error url is not a SafeFields key
    log.info("x", { url: "u" });
    // … and the runtime drops them too, and strips a query from any URL-like value.
    const sneaky = { Token: "t0k3n", page: "/collab?token=abc", target: "http://h/p?q=secret#f" } as Record<
      string,
      unknown
    >;
    log.info("probe", sneaky as { page: string });
    const probe = JSON.parse(logs.lines.at(-1)!);
    expect(probe).toMatchObject({ level: "info", msg: "probe", page: "/collab", target: "http://h/p" });
    expect(probe.Token).toBeUndefined();
    expect(typeof probe.time).toBe("string");

    // A whole session: a refused token, an accepted writer, edits, a disconnect.
    const r = await running();
    const c = claims(Date.now());
    const token = makeToken(c, r.cfg.collabTokenSecret);
    const bad = provider({
      url: `${r.url}?token=${token}&x=query-marker`,
      name: `page:${claims(Date.now()).pid}`,
      token,
    });
    expect(await bad.outcome).toEqual({ failed: "4401" });
    const good = provider({ url: `${r.url}?x=query-marker`, name: `page:${c.pid}`, token });
    expect(await good.outcome).toBe("synced");
    good.doc.getText("t").insert(0, "SECRET-CONTENT-MARKER");
    await waitFor(
      () => r.collab.hocuspocus.documents.get(`page:${c.pid}`)?.getText("t").toString() === "SECRET-CONTENT-MARKER",
    );
    expect(await rawUpgrade(r.port, "/elsewhere?token=abc", { Origin: BASE_URL })).toBe(404);
    expect(await rawUpgrade(r.port, "/collab?token=abc", { Origin: "https://evil.example" })).toBe(403);
    good.destroy();
    await r.collab.shutdown();

    const all = [...logs.lines, ...consoleLines];
    expect(logs.lines.length).toBeGreaterThan(3);
    for (const line of logs.lines) expect(() => JSON.parse(line)).not.toThrow();
    const [, payload, mac] = token.split(".");
    for (const line of all) {
      expect(line).not.toContain(payload);
      expect(line).not.toContain(mac);
      expect(line).not.toContain("SECRET-CONTENT-MARKER");
      expect(line).not.toContain("query-marker");
      expect(line).not.toContain("token=");
      expect(line).not.toMatch(/\?[^"\s]*=/);
    }
    // The refusals are logged, with their reason.
    expect(logs.lines.some((l) => l.includes('"code":"wrong_document"'))).toBe(true);
    expect(logs.lines.some((l) => l.includes('"status":404'))).toBe(true);
    expect(logs.lines.some((l) => l.includes('"status":403'))).toBe(true);
  });
});
