import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { HttpApiClient, type CheckFailure, type CheckPair } from "../src/api.js";
import { randomSecret } from "./helpers.js";

type Seen = { method: string; path: string; auth: string; type: string; body: Buffer };
type Reply = { status: number; headers?: Record<string, string>; body?: string | Buffer; delayMs?: number };

const servers: http.Server[] = [];
const raws: net.Server[] = [];
afterEach(async () => {
  for (const s of raws.splice(0)) s.close();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

/** A stand-in for the api's internal listener answering from `reply`. */
async function fakeInternal(reply: (seen: Seen) => Reply): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const s: Seen = {
        method: req.method ?? "",
        path: req.url ?? "",
        auth: req.headers.authorization ?? "",
        type: req.headers["content-type"] ?? "",
        body: Buffer.concat(chunks),
      };
      seen.push(s);
      const r = reply(s);
      setTimeout(() => {
        res.writeHead(r.status, r.headers ?? {});
        res.end(r.body ?? "");
      }, r.delayMs ?? 0);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const PAGE = "6f1c1a52-6d55-4a4e-9a55-0e4f1d2b3c4d";
const PROJECT = "0b8f8f39-3c0e-4f5e-8f5c-6b1d1c2a3e4f";
const USER = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const SESSION = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";

describe("HttpApiClient", () => {
  test("load: bearer, JSON body, octet-stream state with X-Page-Project and X-Content-Rev; 403/404/410/other mapped", async () => {
    const secret = randomSecret();
    const state = Buffer.from([1, 2, 3, 250]);
    let status = 200;
    const f = await fakeInternal((): Reply =>
      status === 200
        ? { status, headers: { "Content-Type": "application/octet-stream", "X-Page-Project": PROJECT, "X-Content-Rev": "7" }, body: state }
        : { status, headers: { "Content-Type": "application/json" }, body: '{"error":{"code":"x","message":"y"}}' },
    );
    const api = new HttpApiClient(`${f.url}/`, Buffer.from(secret));
    expect(await api.load(PAGE)).toEqual({ kind: "ok", state: new Uint8Array(state), projectId: PROJECT, contentRev: 7 });
    expect(f.seen[0]).toMatchObject({ method: "POST", path: "/internal/collab/load", auth: `Bearer ${secret}`, type: "application/json" });
    expect(JSON.parse(f.seen[0]!.body.toString())).toEqual({ page_id: PAGE });
    const cases: Array<[number, string]> = [[403, "no_grant"], [404, "not_found"], [410, "deleted"], [503, "unavailable"], [500, "unavailable"], [401, "unavailable"]];
    for (const [s, kind] of cases) {
      status = s;
      expect((await api.load(PAGE)).kind, String(s)).toBe(kind);
    }
  });

  test("load: missing or malformed X-Page-Project / X-Content-Rev is unavailable, never ok", async () => {
    const variants: Array<Record<string, string>> = [
      { "X-Content-Rev": "1" },
      { "X-Page-Project": PROJECT },
      { "X-Page-Project": "not-a-uuid", "X-Content-Rev": "1" },
      { "X-Page-Project": PROJECT, "X-Content-Rev": "-1" },
      { "X-Page-Project": PROJECT, "X-Content-Rev": "1.5" },
    ];
    let i = 0;
    const f = await fakeInternal(() => ({ status: 200, headers: variants[i++]! }));
    const api = new HttpApiClient(f.url, Buffer.from(randomSecret()));
    for (const v of variants) expect((await api.load(PAGE)).kind, JSON.stringify(v)).toBe("unavailable");
  });

  test("store: body with standard base64 state; 200/409/413/422/400/403/404/410/503/5xx mapped; 409 state decoded", async () => {
    let reply: Reply = { status: 200, body: '{"content_rev":4,"emitted":true}' };
    const f = await fakeInternal(() => reply);
    const api = new HttpApiClient(f.url, Buffer.from(randomSecret()));
    const req = {
      pageId: PAGE,
      baseRev: 3,
      state: new Uint8Array([0xfb, 0xff, 0x00, 0x10]),
      content: { type: "doc", content: [] },
      editorIds: [USER],
      lastEditorId: USER,
    };
    expect(await api.store(req)).toEqual({ kind: "ok", contentRev: 4, emitted: true });
    expect(f.seen[0]!.path).toBe("/internal/collab/store");
    expect(JSON.parse(f.seen[0]!.body.toString())).toEqual({
      page_id: PAGE,
      base_rev: 3,
      state_b64: "+/8AEA==", // standard alphabet with padding (P6)
      content: { type: "doc", content: [] },
      editor_ids: [USER],
      last_editor_id: USER,
    });
    reply = {
      status: 409,
      body: JSON.stringify({ error: { code: "stale_store", message: "Isi halaman sudah berubah." }, content_rev: 9, state_b64: "AQID" }),
    };
    expect(await api.store(req)).toEqual({ kind: "stale", contentRev: 9, state: new Uint8Array([1, 2, 3]) });
    const map: Array<[number, string]> = [[413, "too_large"], [422, "rejected"], [400, "rejected"], [403, "no_grant"], [410, "gone"], [404, "gone"], [503, "retry"], [502, "retry"], [500, "retry"], [401, "retry"], [429, "retry"]];
    for (const [status, kind] of map) {
      reply = { status, body: "{}" };
      expect((await api.store(req)).kind, String(status)).toBe(kind);
    }
    expect(await api.store({ ...req, lastEditorId: null })).toMatchObject({ kind: "retry" });
    expect(JSON.parse(f.seen.at(-1)!.body.toString()).last_editor_id).toBeNull();
    // A 200 or 409 whose body is not what Go sends is a retry, never a guess.
    for (const body of ["nope", '{"content_rev":"4"}', '{"content_rev":2}', "{}"]) {
      reply = { status: 200, body };
      expect((await api.store(req)).kind, body).toBe(body === '{"content_rev":2}' ? "ok" : "retry");
    }
    reply = { status: 409, body: '{"content_rev":9}' };
    expect((await api.store(req)).kind).toBe("retry");
    // An empty state (rev 0, or a restored backup) is a valid 409 answer.
    reply = { status: 409, body: '{"content_rev":0,"state_b64":""}' };
    expect(await api.store(req)).toEqual({ kind: "stale", contentRev: 0, state: new Uint8Array() });
  });

  test("network failure and the 10 s timeout are retries", async () => {
    const dead = new HttpApiClient("http://127.0.0.1:1", Buffer.from(randomSecret()));
    const req = { pageId: PAGE, baseRev: 0, state: new Uint8Array(), content: {}, editorIds: [], lastEditorId: null };
    expect(await dead.store(req)).toEqual({ kind: "retry", status: 0 });
    expect(await dead.load(PAGE)).toEqual({ kind: "unavailable", status: 0 });
    const f = await fakeInternal(() => ({ status: 200, body: '{"content_rev":1,"emitted":false}', delayMs: 300 }));
    const slow = new HttpApiClient(f.url, Buffer.from(randomSecret()), 100);
    expect(await slow.store(req)).toEqual({ kind: "retry", status: 0 });
    expect(new HttpApiClient(f.url, Buffer.from(randomSecret())).timeoutMs).toBe(10_000);
  });

  test("check: pairs grouped per page in the request, results flattened; non-200 throws", async () => {
    let status = 200;
    const f = await fakeInternal((s) => {
      const body = JSON.parse(s.body.toString()) as { checks: Array<{ page_id: string; users: Array<{ user_id: string; session_id: string }> }> };
      return {
        status,
        body: JSON.stringify({
          results: body.checks.map((c) => ({ page_id: c.page_id, users: c.users.map((u) => ({ ...u, mode: "read" })) })),
        }),
      };
    });
    const api = new HttpApiClient(f.url, Buffer.from(randomSecret()));
    const pairs = [
      { pageId: PAGE, userId: USER, sessionId: SESSION },
      { pageId: PROJECT, userId: USER, sessionId: SESSION },
      { pageId: PAGE, userId: SESSION, sessionId: USER },
    ];
    const res = await api.check(pairs);
    expect(JSON.parse(f.seen[0]!.body.toString())).toEqual({
      checks: [
        { page_id: PAGE, users: [{ user_id: USER, session_id: SESSION }, { user_id: SESSION, session_id: USER }] },
        { page_id: PROJECT, users: [{ user_id: USER, session_id: SESSION }] },
      ],
    });
    expect(res).toHaveLength(3);
    expect(res).toContainEqual({ pageId: PROJECT, userId: USER, sessionId: SESSION, mode: "read" });
    status = 503;
    await expect(api.check(pairs)).rejects.toThrow(/503/);
    // The caller's own, shorter timeout (the connect check).
    const hung = new HttpApiClient((await fakeInternal(() => ({ status: 200, body: '{"results":[]}', delayMs: 2_000 }))).url, Buffer.from(randomSecret()));
    const t0 = Date.now();
    await expect(hung.check(pairs, 100)).rejects.toMatchObject({ reason: "api_slow" });
    expect(Date.now() - t0).toBeLessThan(1_500);
    await expect(api.check(Array.from({ length: 501 }, () => pairs[0]!))).rejects.toThrow(/500/);
  });

  test("check without a usable answer: network, 502, 504 → api_unreachable; timeout, 503 → api_slow; anything else → bad_answer", async () => {
    const pairs: CheckPair[] = [{ pageId: PAGE, userId: USER, sessionId: SESSION }];
    const secret = Buffer.from(randomSecret());
    const reason = async (url: string, timeoutMs = 5_000, key = secret): Promise<CheckFailure | "answered"> => {
      try {
        await new HttpApiClient(url, key).check(pairs, timeoutMs);
        return "answered";
      } catch (e) {
        return (e as { reason: CheckFailure }).reason;
      }
    };
    let reply: Reply = { status: 200 };
    const f = await fakeInternal(() => reply);
    const good = JSON.stringify({ results: [{ page_id: PAGE, users: [{ user_id: USER, session_id: SESSION, mode: "write" }] }] });
    const statuses: Array<[number, CheckFailure]> = [
      [502, "api_unreachable"], [504, "api_unreachable"], [503, "api_slow"],
      [400, "bad_answer"], [401, "bad_answer"], [403, "bad_answer"], [404, "bad_answer"], [422, "bad_answer"], [429, "bad_answer"],
      [500, "bad_answer"], [201, "bad_answer"], [204, "bad_answer"],
    ];
    for (const [status, want] of statuses) {
      reply = { status, ...(status === 204 ? {} : { body: good }) };
      expect(await reason(f.url), String(status)).toBe(want);
    }
    // A redirect is not followed (the secret goes nowhere else) and is no answer.
    const elsewhere = await fakeInternal(() => ({ status: 200, body: good }));
    reply = { status: 307, headers: { Location: `${elsewhere.url}/internal/collab/check` } };
    expect(await reason(f.url)).toBe("bad_answer");
    expect(elsewhere.seen).toHaveLength(0);
    // 200, but not a check answer.
    for (const body of ["", "<html>", "null", "[]", "{}", '{"results":{}}', good.slice(0, -5)]) {
      reply = { status: 200, body };
      expect(await reason(f.url), body).toBe("bad_answer");
    }
    reply = { status: 200, body: good };
    expect(await reason(f.url)).toBe("answered");
    reply = { status: 200, body: good, delayMs: 2_000 };
    expect(await reason(f.url, 100)).toBe("api_slow");

    // Below HTTP: raw servers.
    const raw = async (onData: (s: net.Socket) => void): Promise<string> => {
      const server = net.createServer((s) => {
        s.on("error", () => {});
        s.once("data", () => onData(s));
      });
      raws.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const head = `HTTP/1.1 200 OK\r\nContent-Length: ${good.length}\r\n\r\n`;
    expect(await reason(await raw((s) => s.destroy()))).toBe("api_unreachable"); // hung up before answering
    expect(await reason(await raw((s) => s.end(head + good.slice(0, 20))))).toBe("api_unreachable"); // cut off halfway
    expect(await reason(await raw((s) => s.write(head + good.slice(0, 20))), 200)).toBe("api_slow"); // stuck halfway
    expect(await reason(await raw((s) => s.end("220 smtp ready\r\n")))).toBe("bad_answer"); // not HTTP at all
    const closed = await raw(() => {});
    await new Promise((r) => raws.at(-1)!.close(r));
    expect(await reason(closed)).toBe("api_unreachable"); // connection refused
    // The client's own mistakes never count as "unreachable".
    expect(await reason(f.url, 1_000, Buffer.from("rahasia\nsalah"))).toBe("bad_answer");
    expect(await reason("http://127.0.0.1:1", 1_000)).toBe("bad_answer"); // a port fetch refuses to use
  });
});
