export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The parsed JSON error body, when there was one (a 409 carries the current `item`). */
  readonly body?: unknown;
  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.body = body;
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** What every write refused during a board reload (ProjectSync `resyncing`) says. */
export const RESYNC_MESSAGE = "Papan sedang disinkronkan, coba lagi";

/**
 * How long an ordinary write may take. The api itself waits up to 15 s for a project an import is holding and then
 * answers 503 project_busy (nothing written, its message says so); giving up earlier would hide that answer.
 */
export const WRITE_TIMEOUT_MS = 20_000;

/** 503 project_busy: the project was held too long (an import). Nothing was written; the api's message asks to try again. */
export const isProjectBusy = (err: unknown): err is ApiError => err instanceof ApiError && err.code === "project_busy";

/** A failed request in words: the api's own message, else `fallback` (no connection, a timeout, not an api answer). */
export function apiErrorText(err: unknown, fallback: string): string {
  return err instanceof ApiError && err.status !== 0 ? err.message : fallback;
}

/** No answer arrived, or not a readable one: the api may have carried the write out all the same. */
export function isLostAnswer(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status === 0 || err.code === "bad_response" || (err.status >= 502 && err.code === "http_error");
}

export type ApiInit = RequestInit & {
  json?: unknown;
  mutationId?: string;
  /** Give up after this long: ApiError(0, "timeout"), distinct from a caller's own abort. */
  timeoutMs?: number;
};

export function newMutationId(): string {
  return crypto.randomUUID();
}

/** Same-origin JSON fetch. Errors are always ApiError; 204 resolves to undefined. */
export async function apiFetch<T>(path: string, init: ApiInit = {}): Promise<T> {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error(`apiFetch: path must be same-origin and start with "/": ${path}`);
  }
  const { json, mutationId, timeoutMs, headers: extra, ...rest } = init;
  const headers = new Headers(extra);
  let body = rest.body;
  if (json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(json);
  }
  if (mutationId) headers.set("X-Client-Mutation-Id", mutationId);

  let signal = rest.signal ?? undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined) {
    const ctl = new AbortController();
    const caller = rest.signal;
    if (caller) {
      if (caller.aborted) ctl.abort(caller.reason);
      else caller.addEventListener("abort", () => ctl.abort(caller.reason), { once: true });
    }
    timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);
    signal = ctl.signal;
  }

  let res: Response;
  try {
    res = await fetch(path, { ...rest, signal, body, headers, credentials: "same-origin" });
  } catch (err) {
    if (timedOut) throw new ApiError(0, "timeout", "Server tidak merespons");
    if ((err as { name?: string } | null)?.name === "AbortError") throw err;
    throw new ApiError(0, "network", "Tidak dapat terhubung ke server");
  } finally {
    // Headers are in; a slow body is the browser's business from here on.
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!res.ok) {
    let code = "http_error";
    let message = `Permintaan gagal (${res.status})`;
    let body: unknown;
    try {
      const data = await res.json();
      body = data;
      if (data?.error?.code) code = String(data.error.code);
      if (data?.error?.message) message = String(data.error.message);
    } catch {
      /* non-JSON error body: keep the generic message */
    }
    throw new ApiError(res.status, code, message, body);
  }
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError(res.status, "bad_response", "Respons server tidak valid");
  }
}
