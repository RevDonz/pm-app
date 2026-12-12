// The life of a page against the real collab server (collab/src) with its own test double of the Go api, over
// real sockets and real time. Needs collab/ with its packages installed (`npm ci` there), else it is skipped.
// COLLAB_DIR names another checkout.
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { bannerFor, chipFor } from "@/lib/collab";
import { unsentPages } from "@/lib/unsentPages";
import { CollabSession } from "./collabSession";
import { lines as allLines, type } from "./collabTestkit";

const COLLAB = process.env.COLLAB_DIR ?? path.resolve(import.meta.dirname, "../../../../collab");
const ready = ["src/server.ts", "node_modules/@hocuspocus/server"].every((f) => existsSync(path.join(COLLAB, f)));
// Paths, not imports: collab/ is another package with its own packages.
const load = (file: string) => import(/* @vite-ignore */ `/@fs${path.join(COLLAB, file)}`);

/* eslint-disable @typescript-eslint/no-explicit-any -- the types of the other package are not on this one's path */
interface Running {
  collab: any;
  url: string;
  go: any;
  cfg: any;
}
/** Without the empty paragraph that collab puts into a page that has none. */
const lines = (doc: Parameters<typeof allLines>[0]) => allLines(doc).filter((l) => l !== "");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = (ok: () => boolean, ms = 8_000) => vi.waitFor(() => expect(ok()).toBe(true), { timeout: ms, interval: 20 });

describe.skipIf(!ready)("a page against the real collab server", { timeout: 30_000 }, () => {
  let cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    unsentPages.dropAll();
    for (const f of cleanup.reverse()) await f();
    cleanup = [];
    vi.unstubAllGlobals();
  });

  /** A server, and an api that gives tokens for it. */
  async function world() {
    const { testConfig, startCollab, claims, makeToken, wsWithOrigin } = await load("test/helpers.ts");
    const cfg = testConfig({ baseUrl: window.location.origin });
    let now: Running = await startCollab(cfg);
    const port = (now.collab.address() as { port: number }).port;
    const c = claims(Date.now());
    const { go } = now;
    go.addPage({ pageId: c.pid, projectId: c.prj });
    const w = {
      go,
      page: c.pid as string,
      mode: "write" as "write" | "read",
      status: 200,
      tokens: 0,
      stop: () => now.collab.shutdown(),
      start: async () => {
        now = await startCollab({ ...cfg, port }, { api: go });
      },
      get controls() {
        return now.collab.controls;
      },
      project: c.prj as string,
      as(userId: string) {
        const s = new CollabSession(c.pid, userId, true);
        const leave = s.retain({ onUnsent: () => {} });
        cleanup.push(() => {
          leave();
          s.drop();
        });
        return Object.assign(s, { away: leave });
      },
    };
    vi.stubGlobal("WebSocket", wsWithOrigin(window.location.origin)); // jsdom's own does not work inside vitest
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("", "AbortError");
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (w.status !== 200) return json({ error: { code: "page_not_found", message: "Halaman tidak ditemukan." } }, w.status);
      if (!url.endsWith("/collab-token")) return json({ page: {}, content: null, mode: w.mode });
      w.tokens++;
      const t = { ...claims(Date.now()), pid: c.pid, prj: c.prj, uid: c.uid, sid: c.sid, m: w.mode === "write" ? "w" : "r" };
      return json({ token: makeToken(t, cfg.collabTokenSecret), expires_at: "", url: `ws://127.0.0.1:${port}/collab`, document: `page:${c.pid}`, mode: w.mode });
    });
    cleanup.push(() => now.collab.shutdown(100));
    return w;
  }
  const chip = (s: CollabSession) => chipFor(s.getSnapshot().input)?.text ?? null;
  const synced = (s: CollabSession) => until(() => s.getSnapshot().input.inSync);
  const saved = (s: CollabSession) => until(() => chip(s) === "Tersimpan");
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  test("type, store, saved; a second person sees it; both type at once", async () => {
    const w = await world();
    const a = w.as(A);
    await synced(a);
    type(a.doc, "satu");
    expect(chip(a)).toBe("Menyimpan…");
    await saved(a);
    const b = w.as(B);
    await synced(b);
    expect(lines(b.doc)).toEqual(["satu"]);
    for (let i = 0; i < 10; i++) {
      type(a.doc, `a${i}`);
      type(b.doc, `b${i}`);
      await wait(30);
    }
    await saved(a);
    await saved(b);
    expect(lines(a.doc)).toEqual(lines(b.doc));
    expect([...lines(a.doc)].sort()).toEqual(["satu", ...Array.from({ length: 10 }, (_, i) => [`a${i}`, `b${i}`]).flat()].sort());
  });

  test("the server restarts while two people type, one line a moment: every line once, for both, and stored", async () => {
    const w = await world();
    const a = w.as(A);
    const b = w.as(B);
    await synced(a);
    await synced(b);
    let n = 0;
    const typing = setInterval(() => {
      type(a.doc, `a${n}`);
      type(b.doc, `b${n++}`);
    }, 50);
    await wait(500);
    await w.stop();
    await wait(1_000);
    expect(a.getSnapshot().input.inSync).toBe(false);
    await w.start();
    const started = Date.now();
    await synced(a);
    await synced(b);
    expect(Date.now() - started).toBeLessThan(5_000);
    await wait(300);
    clearInterval(typing);
    await saved(a);
    await saved(b);
    const want = Array.from({ length: n }, (_, i) => [`a${i}`, `b${i}`]).flat().sort();
    expect([...lines(a.doc)].sort()).toEqual(want);
    expect(lines(b.doc)).toEqual(lines(a.doc));
    const c = w.as(A);
    await synced(c);
    expect(lines(c.doc)).toEqual(lines(a.doc));
    expect(w.tokens).toBeGreaterThanOrEqual(5); // a new one for every connect
  });

  test("typed while the server is away, then the page is left: it still arrives", async () => {
    const w = await world();
    const a = w.as(A);
    await synced(a);
    await w.stop();
    type(a.doc, "luring");
    a.away();
    await wait(300);
    await w.start();
    const b = w.as(B);
    await until(() => lines(b.doc).includes("luring"));
  });

  test("a paste over 1 MiB: 1009, its banner, the text stays, no second try", async () => {
    const w = await world();
    const a = w.as(A);
    await synced(a);
    type(a.doc, "x".repeat(1_100_000));
    await until(() => bannerFor(a.getSnapshot().input)?.kind === "too-large");
    const { tokens } = w;
    await wait(1_500);
    expect(w.tokens).toBe(tokens);
    expect(lines(a.doc)[0]).toHaveLength(1_100_000);
  });

  test("deleted by a colleague: 4410 with their id", async () => {
    const w = await world();
    const a = w.as(A);
    await synced(a);
    w.controls.evict(w.page, B);
    await until(() => a.getSnapshot().ended !== null);
    expect(a.getSnapshot().ended).toEqual({ kind: "deleted", actorUserId: B });
  });

  test("access taken away: 4403, then the api's 404", async () => {
    const w = await world();
    const a = w.as(A);
    await synced(a);
    w.go.checkMode = () => "none";
    w.status = 404;
    w.controls.recheck(w.project);
    await until(() => a.getSnapshot().ended !== null);
    expect(a.getSnapshot().ended).toEqual({ kind: "revoked" });
  });

  test("the project is archived just after typing: the text is stored, the page goes on read-only, no alarm", async () => {
    const w = await world();
    const a = w.as(A);
    await synced(a);
    type(a.doc, "terakhir");
    await wait(400);
    w.mode = "read";
    w.go.checkMode = () => "read";
    w.controls.recheck(w.project);
    await until(() => a.getSnapshot().input.mode === "read" && a.getSnapshot().input.inSync);
    expect(chip(a)).toBe("Hanya baca");
    for (let i = 0; i < 40; i++) {
      expect(bannerFor(a.getSnapshot().input)).toBeNull();
      await wait(100);
    }
    expect(lines(a.doc)).toEqual(["terakhir"]);
  });

  test("a busy server: the chip says so, and the page opens once there is room", async () => {
    const w = await world();
    w.go.down = true;
    const a = w.as(A);
    await until(() => chip(a) === "Server sedang sibuk. Mencoba lagi…");
    w.go.down = false;
    await synced(a);
    await saved(a);
  });
});
