/**
 * collab → Go, through the api's internal listener only (§5.6.4, G73):
 * `POST /internal/collab/{load,store,check}` with `Authorization: Bearer
 * <COLLAB_TO_API_SECRET>`. The types mirror the wire shapes in camelCase (bytes
 * as Uint8Array, standard base64 with padding on the wire, P6).
 */

/** `POST /internal/collab/load {page_id}`. */
export type LoadResult =
  /** 200: Yjs state (empty when never edited), `X-Page-Project`, `X-Content-Rev`. */
  | { kind: "ok"; state: Uint8Array; projectId: string; contentRev: number }
  /** 403 `no_grant`: the page has no live grant. */
  | { kind: "no_grant" }
  /** 404: no such page. */
  | { kind: "not_found" }
  /** 410 `page_deleted`. */
  | { kind: "deleted" }
  /** Any other status (0 = network failure or timeout), or a malformed 200. */
  | { kind: "unavailable"; status: number };

/** `POST /internal/collab/store {page_id, base_rev, state_b64, content, editor_ids, last_editor_id}`. */
export type StoreRequest = {
  pageId: string;
  /** The `content_rev` this state was built on (monotonic guard, G68). */
  baseRev: number;
  /** `Y.encodeStateAsUpdate(doc)` at the start of this attempt. */
  state: Uint8Array;
  /** `yDocToProsemirrorJSON(doc, "default")`; Go normalises it (G74). */
  content: unknown;
  /** Users who changed the document since the last successful store. */
  editorIds: string[];
  lastEditorId: string | null;
};

export type StoreOutcome =
  /** 200 `{content_rev, emitted}`. */
  | { kind: "ok"; contentRev: number; emitted: boolean }
  /** 409 `stale_store` `{content_rev, state_b64}`: merge the DB state and store again. */
  | { kind: "stale"; contentRev: number; state: Uint8Array }
  /** 413 `page_too_large`. */
  | { kind: "too_large" }
  /** 422 `invalid_content` (and 400): not retried until the next change (P16). */
  | { kind: "rejected" }
  /** 403 `no_grant`: no live write grant; kept and retried slowly (a new load takes it over). */
  | { kind: "no_grant" }
  /** 410 `page_deleted`, or 404 (the page is missing or purged). */
  | { kind: "gone" }
  /** 503 `page_busy`, other 5xx, network failure or timeout: retry with backoff. */
  | { kind: "retry"; status: number };

/** One (page, user, session) triple for `POST /internal/collab/check` (≤ 500 per call). */
export type CheckPair = { pageId: string; userId: string; sessionId: string };

export type CheckResult = CheckPair & { mode: "write" | "read" | "none" };

export interface ApiClient {
  load(pageId: string): Promise<LoadResult>;
  store(req: StoreRequest): Promise<StoreOutcome>;
  /** Rejects without an answer: network, timeout (`timeoutMs`, else the client's own), any status but 200. */
  check(pairs: CheckPair[], timeoutMs?: number): Promise<CheckResult[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Go's limit on an internal body (6 MiB); a larger answer is not read. */
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
/** Go's limit on one check call. */
export const MAX_CHECK_PAIRS = 500;

/**
 * The api's internal endpoints over HTTP. Never logs a URL with a query, a
 * body, or the secret; the timeout (10 s, longer than Go's 3 s lock_timeout plus
 * the save itself) means Go never works for a request collab already gave up.
 */
export class HttpApiClient implements ApiClient {
  private readonly base: string;
  private readonly auth: string;

  constructor(
    baseUrl: string,
    secret: Buffer,
    readonly timeoutMs = 10_000,
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.auth = `Bearer ${secret.toString("utf8")}`;
  }

  async load(pageId: string): Promise<LoadResult> {
    const res = await this.post("/internal/collab/load", { page_id: pageId });
    if (!res) return { kind: "unavailable", status: 0 };
    switch (res.status) {
      case 200: {
        const projectId = res.headers.get("x-page-project") ?? "";
        const revText = res.headers.get("x-content-rev") ?? "";
        const body = await readBody(res);
        if (!body || !UUID.test(projectId) || !/^\d{1,15}$/.test(revText)) return { kind: "unavailable", status: 200 };
        return { kind: "ok", state: body, projectId, contentRev: Number(revText) };
      }
      case 403:
        await res.body?.cancel();
        return { kind: "no_grant" };
      case 404:
        await res.body?.cancel();
        return { kind: "not_found" };
      case 410:
        await res.body?.cancel();
        return { kind: "deleted" };
      default:
        await res.body?.cancel();
        return { kind: "unavailable", status: res.status };
    }
  }

  async store(req: StoreRequest): Promise<StoreOutcome> {
    const res = await this.post("/internal/collab/store", {
      page_id: req.pageId,
      base_rev: req.baseRev,
      state_b64: Buffer.from(req.state).toString("base64"),
      content: req.content,
      editor_ids: req.editorIds,
      last_editor_id: req.lastEditorId,
    });
    if (!res) return { kind: "retry", status: 0 };
    switch (res.status) {
      case 200: {
        const body = await readJson(res);
        if (!body || !isRev(body.content_rev)) return { kind: "retry", status: 200 };
        return { kind: "ok", contentRev: body.content_rev, emitted: body.emitted === true };
      }
      case 409: {
        const body = await readJson(res);
        if (!body || !isRev(body.content_rev) || typeof body.state_b64 !== "string") return { kind: "retry", status: 409 };
        return { kind: "stale", contentRev: body.content_rev, state: new Uint8Array(Buffer.from(body.state_b64, "base64")) };
      }
      case 413:
        await res.body?.cancel();
        return { kind: "too_large" };
      case 400:
      case 422:
        await res.body?.cancel();
        return { kind: "rejected" };
      case 403:
        await res.body?.cancel();
        return { kind: "no_grant" };
      case 404:
      case 410:
        await res.body?.cancel();
        return { kind: "gone" };
      default:
        // 503 page_busy, other 5xx, and anything unexpected (401 = wrong secret,
        // a configuration error that the operator sees as save_failing): retry.
        await res.body?.cancel();
        return { kind: "retry", status: res.status };
    }
  }

  async check(pairs: CheckPair[], timeoutMs?: number): Promise<CheckResult[]> {
    if (pairs.length > MAX_CHECK_PAIRS) throw new Error(`check takes at most ${MAX_CHECK_PAIRS} pairs`);
    const byPage = new Map<string, Array<{ user_id: string; session_id: string }>>();
    for (const p of pairs) {
      const users = byPage.get(p.pageId) ?? [];
      users.push({ user_id: p.userId, session_id: p.sessionId });
      byPage.set(p.pageId, users);
    }
    const res = await this.post("/internal/collab/check", {
      checks: [...byPage].map(([page_id, users]) => ({ page_id, users })),
    }, timeoutMs);
    if (!res) throw new Error("check failed: network");
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`check failed: ${res.status}`);
    }
    const body = await readJson(res);
    const out: CheckResult[] = [];
    const results = Array.isArray(body?.results) ? body.results : null;
    if (!results) throw new Error("check failed: malformed answer");
    for (const r of results as Array<Record<string, unknown>>) {
      if (typeof r.page_id !== "string" || !Array.isArray(r.users)) continue;
      for (const u of r.users as Array<Record<string, unknown>>) {
        if (typeof u.user_id !== "string" || typeof u.session_id !== "string") continue;
        const mode = u.mode === "write" || u.mode === "read" ? u.mode : "none";
        out.push({ pageId: r.page_id, userId: u.user_id, sessionId: u.session_id, mode });
      }
    }
    return out;
  }

  /** POST JSON; null on a network failure or timeout. */
  private async post(path: string, body: unknown, timeoutMs = this.timeoutMs): Promise<Response | null> {
    try {
      return await fetch(`${this.base}${path}`, {
        method: "POST",
        headers: { Authorization: this.auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      return null;
    }
  }
}

function isRev(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

async function readBody(res: Response): Promise<Uint8Array | null> {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len > MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    return null;
  }
  try {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > MAX_RESPONSE_BYTES ? null : buf;
  } catch {
    return null;
  }
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  const buf = await readBody(res);
  if (!buf) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(buf).toString("utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
