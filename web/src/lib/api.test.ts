import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiErrorText, apiFetch, newMutationId, RESYNC_MESSAGE } from "./api";

function mockFetch(res: Response | Error | DOMException) {
  const f = vi.fn<typeof fetch>(async () => {
    if (!(res instanceof Response)) throw res;
    return res;
  });
  vi.stubGlobal("fetch", f);
  return f;
}
afterEach(() => vi.unstubAllGlobals());

describe("apiFetch", () => {
  it("returns parsed JSON and uses same-origin credentials", async () => {
    const f = mockFetch(Response.json({ a: 1 }));
    await expect(apiFetch<{ a: number }>("/api/me")).resolves.toEqual({ a: 1 });
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.credentials).toBe("same-origin");
  });

  it("serializes json with content type and sends the mutation id", async () => {
    const f = mockFetch(Response.json({ ok: true }));
    await apiFetch("/api/auth/login", { method: "POST", json: { email: "a@b.c" }, mutationId: "m-1" });
    const init = f.mock.calls[0][1] as RequestInit;
    const h = new Headers(init.headers);
    expect(init.body).toBe('{"email":"a@b.c"}');
    expect(h.get("Content-Type")).toBe("application/json");
    expect(h.get("X-Client-Mutation-Id")).toBe("m-1");
  });

  it("omits Content-Type and mutation header when not given", async () => {
    const f = mockFetch(Response.json({}));
    await apiFetch("/api/me");
    const h = new Headers((f.mock.calls[0][1] as RequestInit).headers);
    expect(h.has("Content-Type")).toBe(false);
    expect(h.has("X-Client-Mutation-Id")).toBe(false);
  });

  it("returns undefined on 204", async () => {
    mockFetch(new Response(null, { status: 204 }));
    await expect(apiFetch("/api/auth/logout", { method: "POST" })).resolves.toBeUndefined();
  });

  it("throws ApiError parsed from the error envelope", async () => {
    mockFetch(Response.json({ error: { code: "invalid_credentials", message: "Email atau password salah" } }, { status: 401 }));
    const err = await apiFetch("/api/auth/login", { method: "POST", json: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, code: "invalid_credentials", message: "Email atau password salah" });
  });

  it("keeps the parsed error body (a 409 carries the current item)", async () => {
    mockFetch(Response.json({ error: { code: "version_conflict", message: "x" }, item: { id: "i1", version: 5 } }, { status: 409 }));
    const err = (await apiFetch("/api/items/i1", { method: "PATCH", json: {} }).catch((e) => e)) as ApiError;
    expect(err.body).toMatchObject({ item: { id: "i1", version: 5 } });
  });

  it("throws a generic ApiError when the error body is not JSON", async () => {
    mockFetch(new Response("<html>bad gateway</html>", { status: 502 }));
    const err = (await apiFetch("/api/me").catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(502);
    expect(err.message).toBeTruthy();
  });

  it("maps network failures to ApiError(0, 'network')", async () => {
    mockFetch(new TypeError("Failed to fetch"));
    const err = await apiFetch("/api/me").catch((e) => e);
    expect(err).toMatchObject({ status: 0, code: "network", message: "Tidak dapat terhubung ke server" });
  });
});

describe("apiFetch timeout", () => {
  const hang = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn((_: unknown, init: RequestInit) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))))),
    );

  it("gives ApiError(0, timeout) when nothing answers in time", async () => {
    vi.useFakeTimers();
    hang();
    const p = apiFetch("/api/x", { timeoutMs: 50 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60);
    const err = await p;
    vi.useRealTimers();
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: "timeout", message: "Server tidak merespons" });
  });

  it("a caller abort stays an AbortError, and a fast answer clears the timer", async () => {
    hang();
    const ctl = new AbortController();
    const p = apiFetch("/api/x", { timeoutMs: 10_000, signal: ctl.signal }).catch((e) => e);
    ctl.abort();
    expect(((await p) as Error).name).toBe("AbortError");

    vi.useFakeTimers();
    mockFetch(Response.json({ ok: 1 }));
    await expect(apiFetch("/api/x", { timeoutMs: 50 })).resolves.toEqual({ ok: 1 });
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe("apiFetch contract", () => {
  it("throws bad_response on an empty 2xx body", async () => {
    mockFetch(new Response("", { status: 200 }));
    const err = (await apiFetch("/api/me").catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 200, code: "bad_response", message: "Respons server tidak valid" });
  });

  it("throws bad_response on a non-JSON 2xx body", async () => {
    mockFetch(new Response("<html>", { status: 200 }));
    const err = (await apiFetch("/api/me").catch((e) => e)) as ApiError;
    expect(err).toMatchObject({ code: "bad_response" });
  });

  it("rethrows AbortError unchanged", async () => {
    const abort = new DOMException("aborted", "AbortError");
    mockFetch(abort);
    await expect(apiFetch("/api/me")).rejects.toBe(abort);
  });

  it("rejects paths that do not start with /", async () => {
    const f = mockFetch(Response.json({}));
    await expect(apiFetch("https://evil.example/api/me")).rejects.toThrow();
    await expect(apiFetch("api/me")).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });
});

describe("newMutationId", () => {
  it("returns distinct uuids", () => {
    const a = newMutationId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(newMutationId()).not.toBe(a);
  });
});

describe("shared mutation copy (one source for every write path)", () => {
  it("RESYNC_MESSAGE and apiErrorText: the api's own words, else the fallback (no connection, timeout, not an ApiError)", () => {
    expect(RESYNC_MESSAGE).toBe("Papan sedang disinkronkan, coba lagi");
    expect(apiErrorText(new ApiError(409, "item_archived", "Task ini diarsipkan."), "Gagal")).toBe("Task ini diarsipkan.");
    expect(apiErrorText(new ApiError(0, "timeout", "timeout"), "Gagal")).toBe("Gagal");
    expect(apiErrorText(new Error("boom"), "Gagal")).toBe("Gagal");
  });
});
