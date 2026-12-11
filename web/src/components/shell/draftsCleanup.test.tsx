import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import LoginPage from "@/app/(auth)/login/page";
import { loadDraft, saveDraft } from "@/lib/descriptionDraft";
import type { User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { UserMenu } from "./UserMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), replace: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const me = { id: "u1", email: "a@x.test", name: "A", handle: "a", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
const d = { type: "doc", content: [{ type: "paragraph" }] };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mocks.apiFetch.mockReset();
  mocks.replace.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  saveDraft("i1", "u1", d, 1);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  sessionStorage.clear();
});

describe("drafts do not outlive the session", () => {
  test("logout clears every description draft", async () => {
    mocks.apiFetch.mockResolvedValue({});
    act(() =>
      root.render(
        <UserProvider value={me}>
          <UserMenu />
        </UserProvider>,
      ),
    );
    const trigger = host.querySelector<HTMLElement>('[aria-label="Menu pengguna"]')!;
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const out = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.textContent?.includes("Keluar"))!;
    await act(async () => out.click());
    expect(mocks.replace).toHaveBeenCalledWith("/login");
    expect(loadDraft("i1", "u1")).toBeNull();
  });

  test("a failed logout keeps the drafts", async () => {
    mocks.apiFetch.mockRejectedValue(new Error("x"));
    act(() =>
      root.render(
        <UserProvider value={me}>
          <UserMenu />
        </UserProvider>,
      ),
    );
    const trigger = host.querySelector<HTMLElement>('[aria-label="Menu pengguna"]')!;
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const out = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.textContent?.includes("Keluar"))!;
    await act(async () => out.click());
    expect(loadDraft("i1", "u1")).not.toBeNull();
  });

  test("opening the login page clears every description draft", () => {
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <LoginPage />
        </QueryClientProvider>,
      ),
    );
    expect(loadDraft("i1", "u1")).toBeNull();
  });
});
