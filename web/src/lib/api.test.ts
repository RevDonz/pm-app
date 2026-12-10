import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch, newMutationId } from "./api";

function mockFetch(res: Response | Error) {
  const f = vi.fn<typeof fetch>(async () => {
    if (res instanceof Error) throw res;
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

describe("newMutationId", () => {
  it("returns distinct uuids", () => {
    const a = newMutationId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(newMutationId()).not.toBe(a);
  });
});
