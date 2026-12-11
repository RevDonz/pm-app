/**
 * collab → Go, through the api's internal listener only (§5.6.4, G73):
 * `POST /internal/collab/{load,store,check}` with `Authorization: Bearer
 * <COLLAB_TO_API_SECRET>`. The HTTP implementation arrives in T15; these types
 * mirror the wire shapes in camelCase (bytes as Uint8Array, base64 on the wire).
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
  | { kind: "deleted" };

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
  /** 422 `invalid_content`: not retried until the next change (P16). */
  | { kind: "rejected" }
  /** 410 `page_deleted`. */
  | { kind: "gone" }
  /** 503 `page_busy`, other 5xx, network failure or timeout: retry with backoff. */
  | { kind: "retry"; status: number };

/** One (page, user, session) triple for `POST /internal/collab/check` (≤ 500 per call). */
export type CheckPair = { pageId: string; userId: string; sessionId: string };

export type CheckResult = CheckPair & { mode: "write" | "read" | "none" };

export interface ApiClient {
  load(pageId: string): Promise<LoadResult>;
  store(req: StoreRequest): Promise<StoreOutcome>;
  check(pairs: CheckPair[]): Promise<CheckResult[]>;
}
