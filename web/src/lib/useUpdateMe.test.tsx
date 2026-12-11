import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { meKey } from "@/lib/queries";
import type { User } from "@/lib/types";
import { useUpdateMe } from "./useUpdateMe";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const me: User = {
  id: "u1", email: "a@x.test", name: "Andi", handle: "andi", role: "member", avatar_color: "#047857",
  theme: "light", email_notifications: true, email_notify_kinds: ["assigned", "mentioned", "requester_replied"],
};

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let hook: ReturnType<typeof useUpdateMe>;

beforeEach(() => {
  mocks.apiFetch.mockReset();
  localStorage.clear();
  document.documentElement.dataset.theme = "light";
  qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  qc.setQueryData(meKey, me);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  function Probe() {
    hook = useUpdateMe();
    return null;
  }
  act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("useUpdateMe", () => {
  test("applies the change at once, then keeps the server's user", async () => {
    let resolve!: (v: unknown) => void;
    mocks.apiFetch.mockReturnValue(new Promise((r) => (resolve = r)));
    let p!: Promise<unknown>;
    act(() => {
      p = hook.mutateAsync({ theme: "dark", email_notifications: false });
    });
    // Optimistic: cache and <html> already changed before the server answered.
    await vi.waitFor(() => expect((qc.getQueryData(meKey) as User).theme).toBe("dark"));
    expect((qc.getQueryData(meKey) as User).email_notifications).toBe(false);
    expect(document.documentElement.dataset.theme).toBe("dark");
    await act(async () => {
      resolve({ user: { ...me, theme: "dark", email_notifications: false } });
      await p;
    });
    expect((qc.getQueryData(meKey) as User).theme).toBe("dark");
  });

  test("rolls back the cache and the theme when the server refuses, and exposes its message", async () => {
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "invalid_name", "Nama harus 1–100 karakter"));
    await act(async () => {
      await hook.mutateAsync({ name: "", theme: "dark" }).catch(() => {});
    });
    const user = qc.getQueryData(meKey) as User;
    expect(user.name).toBe("Andi");
    expect(user.theme).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(hook.error).toBeInstanceOf(ApiError);
    expect((hook.error as ApiError).message).toBe("Nama harus 1–100 karakter");
  });

  test("a failed save does not undo a newer successful one", async () => {
    let rejectFirst!: (e: unknown) => void;
    mocks.apiFetch
      .mockReturnValueOnce(new Promise((_, rej) => (rejectFirst = rej)))
      .mockResolvedValueOnce({ user: { ...me, email_notifications: false, theme: "light" } });
    let first!: Promise<unknown>;
    act(() => {
      first = hook.mutateAsync({ theme: "dark" }).catch(() => {});
    });
    await act(async () => {
      await hook.mutateAsync({ email_notifications: false });
    });
    await act(async () => {
      rejectFirst(new ApiError(500, "internal", "Gagal"));
      await first;
    });
    const user = qc.getQueryData(meKey) as User;
    expect(user.email_notifications).toBe(false);
    expect(user.theme).toBe("light");
  });
});
