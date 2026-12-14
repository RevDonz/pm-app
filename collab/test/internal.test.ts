import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { probeHealth } from "../src/internal.js";
import { connectProvider, makeToken, pageClaims, sleep, startCollab, waitFor, type Running, type TestClaims, type TestProvider } from "./helpers.js";
import { pageText, textIn } from "./ydoc.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function running(): Promise<Running & { internal: string }> {
  const r = await startCollab();
  cleanups.push(() => r.collab.shutdown(0));
  const a = r.collab.internalAddress() as AddressInfo;
  return { ...r, internal: `http://127.0.0.1:${a.port}` };
}

function open(r: Running, c: TestClaims): TestProvider {
  const p = connectProvider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
  cleanups.push(() => p.destroy());
  return p;
}

function post(r: { internal: string }, path: string, body: unknown, auth?: string): Promise<Response> {
  return fetch(`${r.internal}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth === undefined ? {} : { Authorization: auth }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const bearer = (r: Running) => `Bearer ${r.cfg.apiToCollabSecret.toString("utf8")}`;

describe("internal endpoints", () => {
  test("internal endpoints: no or wrong Bearer (including COLLAB_TO_API_SECRET) → 401; /healthz needs none", async () => {
    const r = await running();
    const health = await fetch(`${r.internal}/healthz`);
    expect(health.status).toBe(200);
    expect(await probeHealth(`${r.internal}/healthz`)).toBe(true);
    expect(await probeHealth("http://127.0.0.1:1/healthz", 500)).toBe(false);
    const wrong = [
      undefined,
      "",
      "Bearer",
      `Bearer ${r.cfg.collabToApiSecret.toString("utf8")}`, // the other direction's secret
      `Bearer ${r.cfg.collabTokenSecret.toString("utf8")}`,
      `Bearer ${r.cfg.apiToCollabSecret.toString("utf8")}x`,
      `bearer ${r.cfg.apiToCollabSecret.toString("utf8")}`,
      r.cfg.apiToCollabSecret.toString("utf8"),
    ];
    for (const path of ["/internal/recheck", "/internal/disconnect", "/internal/evict"]) {
      for (const auth of wrong) {
        const res = await post(r, path, { project_id: "x" }, auth);
        expect(res.status, `${path} ${auth}`).toBe(401);
      }
    }
    // The right secret gets past auth: bodies are then validated.
    expect((await post(r, "/internal/recheck", { project_id: "not-a-uuid" }, bearer(r))).status).toBe(400);
    expect((await post(r, "/internal/disconnect", {}, bearer(r))).status).toBe(400);
    expect((await post(r, "/internal/evict", "{bad json", bearer(r))).status).toBe(400);
    expect((await post(r, "/internal/nope", {}, bearer(r))).status).toBe(404);
    expect((await fetch(`${r.internal}/internal/recheck`, { headers: { Authorization: bearer(r) } })).status).toBe(405);
    // The internal port is not the WebSocket port and serves no upgrade.
    expect(r.internal).not.toContain(`:${r.port}`);
  });

  test("recheck {project_id} → check called for that project's connections; none and write→read closed 4403", async () => {
    const r = await running();
    const page = pageClaims(r.go, Date.now());
    const same = (o: Partial<TestClaims> = {}) => pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj, ...o });
    const revokedC = same();
    const downgradedC = same();
    const alreadyReadC = same({ m: "r" });
    const keep = open(r, page); // stays write
    const revoked = open(r, revokedC); // → none
    const downgraded = open(r, downgradedC); // write → read
    const alreadyRead = open(r, alreadyReadC); // read → read: stays
    const other = open(r, pageClaims(r.go, Date.now())); // another project
    for (const p of [keep, revoked, downgraded, alreadyRead, other]) expect(await p.outcome).toBe("synced");
    const mode: Record<string, "write" | "read" | "none"> = {
      [revokedC.uid]: "none",
      [downgradedC.uid]: "read",
      [alreadyReadC.uid]: "read",
    };
    r.go.checkMode = (p) => mode[p.userId] ?? "write";

    const before = r.go.checks.length; // the connects asked too
    const res = await post(r, "/internal/recheck", { project_id: page.prj }, bearer(r));
    expect(res.status).toBe(202);
    await waitFor(() => revoked.closeCodes.includes(4403) && downgraded.closeCodes.includes(4403), 5_000);
    await sleep(200);
    expect(keep.closeCodes).toEqual([]);
    expect(alreadyRead.closeCodes).toEqual([]);
    expect(other.closeCodes).toEqual([]);
    // Only that project's triples were sent.
    const sent = r.go.checks.slice(before).flat();
    expect(sent.every((p) => p.pageId === page.pid)).toBe(true);
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((p) => `${p.userId}/${p.sessionId}`)).size).toBe(4);
  });

  test("the periodic re-check stores dirty pages before it asks check; a Go-triggered one checks and closes first, then flushes", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const p = open(r, c);
    expect(await p.outcome).toBe("synced");
    textIn(p.doc).insert(0, "typed before the removal");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`))?.length === 24);
    expect(r.go.stores).toHaveLength(0); // within the 2 s debounce
    let storedBeforeCheck = false;
    r.go.checkMode = () => {
      storedBeforeCheck = r.go.text(c.pid) === "typed before the removal";
      return "none";
    };
    await r.collab.rechecker.runOnce(); // the 60 s loop's run
    await waitFor(() => p.closeCodes.includes(4403), 5_000);
    expect(storedBeforeCheck).toBe(true);

    // Go-triggered: check first (grant already gone in Go), close, then flush —
    // the store then meets no_grant and the text stays retained for a new grant.
    r.go.checkMode = null;
    const c2 = pageClaims(r.go, Date.now());
    const p2 = open(r, c2);
    expect(await p2.outcome).toBe("synced");
    textIn(p2.doc).insert(0, "typed before logout");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c2.pid}`))?.length === 19);
    const storesBefore = r.go.stores.length;
    let storedAtCheck = -1;
    r.go.checkMode = () => {
      storedAtCheck = r.go.stores.length;
      r.go.pages.get(c2.pid)!.grant = false; // what Go already did
      return "none";
    };
    expect((await post(r, "/internal/recheck", { project_id: c2.prj }, bearer(r))).status).toBe(202);
    await waitFor(() => p2.closeCodes.includes(4403), 5_000);
    expect(storedAtCheck).toBe(storesBefore); // nothing stored before the check
    await waitFor(() => r.go.stores.some((s) => s.req.pageId === c2.pid && s.outcome?.kind === "no_grant"), 5_000);
    await waitFor(() => r.collab.registry.retainedDoc(c2.pid) !== null, 5_000);
    expect(pageText(r.collab.registry.retainedDoc(c2.pid)!)).toBe("typed before logout");
  });

  test("disconnect by user_id and by session_id close only those connections with 4403", async () => {
    const r = await running();
    const page = pageClaims(r.go, Date.now());
    const u1s1 = page;
    const u1s2 = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj, uid: page.uid });
    const u2 = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj });
    const u2b = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj, uid: u2.uid });
    const ps = [u1s1, u1s2, u2, u2b].map((c) => open(r, c));
    for (const p of ps) expect(await p.outcome).toBe("synced");

    const bySession = await post(r, "/internal/disconnect", { session_id: u2.sid }, bearer(r));
    expect(bySession.status).toBe(200);
    expect(await bySession.json()).toEqual({ closed: 1 });
    await waitFor(() => ps[2]!.closeCodes.includes(4403));
    const byUser = await post(r, "/internal/disconnect", { user_id: page.uid }, bearer(r));
    expect(await byUser.json()).toEqual({ closed: 2 });
    await waitFor(() => ps[0]!.closeCodes.includes(4403) && ps[1]!.closeCodes.includes(4403));
    await sleep(200);
    expect(ps[3]!.closeCodes).toEqual([]);
    expect((await post(r, "/internal/disconnect", { user_id: page.uid, session_id: u2.sid }, bearer(r))).status).toBe(400);
  });

  test("evict → every connection of the page closed 4410 with the actor id; document dropped without a store call", async () => {
    const r = await running();
    const page = pageClaims(r.go, Date.now());
    const other = pageClaims(r.go, Date.now(), { prj: page.prj });
    const ps = [page, pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj })].map((c) => open(r, c));
    const po = open(r, other);
    for (const p of [...ps, po]) expect(await p.outcome).toBe("synced");
    textIn(ps[0]!.doc).insert(0, "dirty, never stored");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${page.pid}`))?.length === 19);

    const actor = pageClaims(r.go, Date.now()).uid;
    const reasons: string[] = [];
    ps[0]!.socket.on("close", ({ event }: { event: { reason: string } }) => reasons.push(event.reason));
    const res = await post(r, "/internal/evict", { page_id: page.pid, actor_user_id: actor }, bearer(r));
    expect(res.status).toBe(200);
    for (const p of ps) await waitFor(() => p.closeCodes.includes(4410));
    expect(reasons).toContain(actor);
    await waitFor(() => !r.collab.hocuspocus.documents.has(`page:${page.pid}`), 5_000);
    expect(r.collab.registry.get(page.pid)).toBeUndefined();
    await sleep(2_500); // past the debounce: still nothing stored
    expect(r.go.stores.filter((s) => s.req.pageId === page.pid)).toHaveLength(0);
    expect(po.closeCodes).toEqual([]);
    // Without an actor the reason is "".
    const c2 = pageClaims(r.go, Date.now());
    const p2 = open(r, c2);
    expect(await p2.outcome).toBe("synced");
    const reasons2: string[] = [];
    p2.socket.on("close", ({ event }: { event: { reason: string } }) => reasons2.push(event.reason));
    expect((await post(r, "/internal/evict", { page_id: c2.pid }, bearer(r))).status).toBe(200);
    await waitFor(() => p2.closeCodes.includes(4410));
    expect(reasons2).toContain("");
  }, 15_000);
});
