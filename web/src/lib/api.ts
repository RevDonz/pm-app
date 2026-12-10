export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export type ApiInit = RequestInit & { json?: unknown; mutationId?: string };

export function newMutationId(): string {
  return crypto.randomUUID();
}

/** Same-origin JSON fetch. Errors are always ApiError; 204 resolves to undefined. */
export async function apiFetch<T>(path: string, init: ApiInit = {}): Promise<T> {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error(`apiFetch: path must be same-origin and start with "/": ${path}`);
  }
  const { json, mutationId, headers: extra, ...rest } = init;
  const headers = new Headers(extra);
  let body = rest.body;
  if (json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(json);
  }
  if (mutationId) headers.set("X-Client-Mutation-Id", mutationId);

  let res: Response;
  try {
    res = await fetch(path, { ...rest, body, headers, credentials: "same-origin" });
  } catch (err) {
    if ((err as { name?: string } | null)?.name === "AbortError") throw err;
    throw new ApiError(0, "network", "Tidak dapat terhubung ke server");
  }

  if (!res.ok) {
    let code = "http_error";
    let message = `Permintaan gagal (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error?.code) code = String(data.error.code);
      if (data?.error?.message) message = String(data.error.message);
    } catch {
      /* non-JSON error body: keep the generic message */
    }
    throw new ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError(res.status, "bad_response", "Respons server tidak valid");
  }
}
