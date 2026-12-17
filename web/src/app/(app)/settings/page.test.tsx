import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import SettingsPage from "./page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), search: "" }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
  usePathname: () => "/settings",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

const user = (role: User["role"]): User => ({
  id: "u1", email: "a@x.test", name: "Andi", handle: "andi", role, avatar_color: "#047857",
  theme: "light", email_notifications: true, email_notify_kinds: [],
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  mocks.search = "";
  mocks.apiFetch.mockReset().mockImplementation(async (path: string) => {
    if (path === "/api/me/tokens") return { tokens: [], active_count: 0, max: 20 };
    if (path === "/api/admin/tokens") return { tokens: [] };
    if (path === "/api/users") return [user("admin")];
    if (path === "/api/projects") return [];
    if (path === "/api/stakeholders") return [];
    if (String(path).startsWith("/api/admin/audit/events")) return { events: [], next_cursor: null };
    throw new Error(`unexpected ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(role: User["role"], search = "") {
  mocks.search = search;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={user(role)}>
          <SettingsPage />
        </UserProvider>
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 10));
  });
}
const tabs = () => [...host.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Bagian pengaturan"] a')];
const current = () => tabs().filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);
const headings = () => [...host.querySelectorAll("h1,h2,h3")].map((h) => h.textContent);

describe("tab Pengaturan", () => {
  test("a member sees only the account tabs; Akun is the default", async () => {
    await render("member");
    expect(tabs().map((a) => a.textContent)).toEqual(["Akun", "Token API"]);
    expect(tabs().map((a) => a.getAttribute("href"))).toEqual(["/settings", "/settings?tab=token"]);
    expect(current()).toEqual(["Akun"]);
    expect(headings()).toContain("Profil");
    expect(headings()).not.toContain("Anggota");
  });

  test("an admin also sees User, Semua token and Audit", async () => {
    await render("admin", "tab=user");
    expect(tabs().map((a) => a.textContent)).toEqual(["Akun", "Token API", "User", "Stakeholder", "Semua token", "Audit"]);
    expect(current()).toEqual(["User"]);
    expect(headings()).toContain("Anggota");
    expect(headings()).not.toContain("Profil");
  });

  test("the URL picks the tab; an unknown one falls back to Akun", async () => {
    await render("member", "tab=token");
    expect(current()).toEqual(["Token API"]);
    expect(host.querySelector("#token-api")).not.toBeNull();
    await render("member", "tab=xyz");
    expect(current()).toEqual(["Akun"]);
  });

  test.each(["user", "stakeholder", "semua-token", "audit"])("a member at ?tab=%s is refused and no admin data is fetched", async (tab) => {
    await render("member", `tab=${tab}`);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Anda tidak punya akses");
    const paths = mocks.apiFetch.mock.calls.map((c) => c[0]);
    expect(paths).not.toContain("/api/users");
    expect(paths).not.toContain("/api/stakeholders");
    expect(paths).not.toContain("/api/admin/tokens");
    expect(paths.filter((p) => String(p).startsWith("/api/admin/audit"))).toEqual([]);
  });
});
