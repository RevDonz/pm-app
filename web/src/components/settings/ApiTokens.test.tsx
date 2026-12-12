import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { TokenDTO } from "@/lib/apiTokens";
import { projectsKey } from "@/lib/queries";
import type { Project, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { AdminTokens } from "@/components/admin/AdminTokens";
import { ApiTokens } from "./ApiTokens";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const me: User = {
  id: "u1", email: "a@x.test", name: "Andi", handle: "andi", role: "admin", avatar_color: "#047857",
  theme: "light", email_notifications: true, email_notify_kinds: [],
};
const token = (id: string, over: Partial<TokenDTO> = {}): TokenDTO => ({
  id, name: `Token ${id}`, prefix: "pm_AbC123", scope: "read", all_projects: true, projects: [],
  created_at: "2026-12-01T03:00:00Z", expires_at: "2027-03-12T17:00:00Z", expires_on: "2027-03-12",
  last_used_at: null, revoked_at: null, revoke_reason: null, active: true, ...over,
});
const SECRET = "pm_contoh-rahasia-untuk-test";
const projects = [{ id: "p1", key: "BIL", name: "Billing", emoji: "💳" }, { id: "p2", key: "OPS", name: "Operasional", emoji: "🛠" }] as Project[];

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let list: TokenDTO[];
/** POST /api/me/tokens and the DELETEs answer through this. */
let write: (path: string, init: { method: string; json?: Record<string, unknown> }) => Promise<unknown>;
beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  list = [];
  write = async () => undefined;
  mocks.apiFetch.mockReset().mockImplementation(async (path: string, init?: { method: string }) => {
    if (init?.method && init.method !== "GET") return write(path, init);
    if (path === "/api/me/tokens") return { tokens: list, active_count: list.filter((t) => t.active).length, max: 20 };
    if (path === "/api/admin/tokens") return { tokens: list.map((t) => ({ ...t, user: { id: "u2", name: "Budi", email: "b@x.test" }, last_used_ip: null })) };
    if (path === "/api/projects") return projects;
    throw new Error(`unexpected ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(projectsKey, projects);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
async function render(ui: React.ReactNode = <ApiTokens />) {
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>{ui}</UserProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim().startsWith(label))!;
  return (l.htmlFor ? document.getElementById(l.htmlFor) : l.querySelector("input")) as HTMLInputElement;
};
function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = async (el: HTMLElement | null | undefined) => {
  await act(async () => el!.click());
  await settle();
};
const described = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");

describe("ApiTokens", () => {
  test("empty, only inactive, and the inactive group without Cabut", async () => {
    await render();
    expect(host.textContent).toContain("Belum ada token.");

    list = [token("a", { active: false, revoked_at: "2026-12-03T03:00:00Z", revoke_reason: "admin" })];
    await act(async () => void (await qc.invalidateQueries()));
    await settle();
    expect(host.textContent).toContain("Belum ada token aktif.");
    expect(host.textContent).toContain("Tidak aktif (30 hari terakhir)");
    expect(host.textContent).toContain("Dicabut admin 3 Des");
    expect(button('Cabut token "Token a"')).toBeUndefined();
    expect(host.textContent).toContain("0 dari 20 token aktif");
  });

  test("a failed load shows 'Token tidak bisa dimuat.' and retries", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "x"));
    await render();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Token tidak bisa dimuat.");
    await click(button("Coba lagi"));
    expect(host.textContent).toContain("Belum ada token.");
  });

  test("create dialog: no project chosen shows 'Pilih minimal satu proyek.'; password required", async () => {
    const post = vi.fn(async () => ({ token: token("b"), secret: SECRET }));
    write = post;
    await render();
    await click(button("Buat token"));
    type(field("Nama"), "Laporan");
    await click(field("Pilih proyek"));
    await click(button("Buat token", dialog()!));
    expect(dialog()!.textContent).toContain("Pilih minimal satu proyek.");
    expect(described(field("Password Anda"))).toContain("Password wajib diisi.");
    expect(post).not.toHaveBeenCalled();

    await click(field("BIL"));
    expect(dialog()!.textContent).not.toContain("Pilih minimal satu proyek.");
    type(field("Password Anda"), "rahasia123");
    await click(button("Buat token", dialog()!));
    expect(post).toHaveBeenCalledTimes(1);
    expect((post.mock.calls[0] as unknown[])[1]).toMatchObject({
      method: "POST",
      json: { name: "Laporan", scope: "read", project_ids: ["p1"], expires_in_days: 90, current_password: "rahasia123" },
    });
  });

  test("'Semua proyek' sends project_ids: null, and the secret lives only in the dialog", async () => {
    let sent: Record<string, unknown> | undefined;
    write = async (_p, init) => {
      sent = init.json;
      return { token: token("b"), secret: SECRET };
    };
    await render();
    await click(button("Buat token"));
    type(field("Nama"), "Laporan");
    type(field("Password Anda"), "rahasia123");
    await click(button("Buat token", dialog()!));
    expect(sent!.project_ids).toBeNull();
    expect(dialog()!.textContent).toContain("Salin token ini sekarang. Token tidak akan ditampilkan lagi.");
    expect(dialog()!.textContent).toContain(SECRET);

    const cached = JSON.stringify([qc.getQueryCache().getAll().map((q) => q.state), qc.getMutationCache().getAll().map((m) => m.state)]);
    expect(cached).not.toContain(SECRET);
    expect(cached).not.toContain("rahasia123");
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href).not.toContain(SECRET);
  });

  test("the curl example never contains a real token", async () => {
    write = async () => ({ token: token("b"), secret: SECRET });
    await render();
    await click(button("Buat token"));
    type(field("Nama"), "Laporan");
    type(field("Password Anda"), "rahasia123");
    await click(button("Buat token", dialog()!));
    const code = dialog()!.querySelector("pre")!.textContent!;
    expect(code).toBe(`curl -H "Authorization: Bearer pm_…" ${window.location.origin}/api/projects`);
    expect(code).not.toContain(SECRET);
  });

  test("the api's errors land on their field; 429 is a form error and the form stays usable", async () => {
    await render();
    await click(button("Buat token"));
    type(field("Nama"), "Laporan");
    type(field("Password Anda"), "salah");
    for (const [err, where] of [
      [new ApiError(403, "wrong_password", "Password salah."), "Password Anda"],
      [new ApiError(422, "invalid_token_name", "Nama token 1–60 karakter."), "Nama"],
    ] as const) {
      write = () => Promise.reject(err);
      await click(button("Buat token", dialog()!));
      expect(described(field(where))).toContain(err.message);
      expect(document.activeElement).toBe(field(where));
    }
    write = () => Promise.reject(new ApiError(429, "rate_limited", "Terlalu banyak percobaan. Coba lagi sebentar lagi."));
    await click(button("Buat token", dialog()!));
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("Terlalu banyak percobaan. Coba lagi sebentar lagi.");
    expect(button("Buat token", dialog()!)!.disabled).toBe(false);
  });

  test("a lost answer says the token may exist and reloads the list", async () => {
    await render();
    await click(button("Buat token"));
    type(field("Nama"), "Laporan");
    type(field("Password Anda"), "rahasia123");
    write = () => Promise.reject(new ApiError(0, "network", "Tidak dapat terhubung ke server"));
    const before = mocks.apiFetch.mock.calls.filter(([p, i]) => p === "/api/me/tokens" && !i?.method).length;
    await click(button("Buat token", dialog()!));
    expect(dialog()!.textContent).toContain("Token mungkin sudah dibuat");
    expect(mocks.apiFetch.mock.calls.filter(([p, i]) => p === "/api/me/tokens" && !i?.method).length).toBeGreaterThan(before);
  });

  test("20 active tokens: Buat token disabled with the help text", async () => {
    list = Array.from({ length: 20 }, (_, i) => token(String(i)));
    await render();
    const b = button("Buat token")!;
    expect(b.disabled).toBe(true);
    expect(described(b)).toContain("Cabut token yang tidak dipakai untuk membuat yang baru.");
    expect(host.textContent).toContain("20 dari 20 token aktif");
  });

  test("Cabut: the exact dialog, one DELETE on a double click, focus back to the heading", async () => {
    list = [token("a")];
    let calls = 0;
    let answer = () => {};
    write = (path) => {
      expect(path).toBe("/api/me/tokens/a");
      calls++;
      return new Promise<void>((r) => (answer = r));
    };
    await render();
    await click(button('Cabut token "Token a"'));
    expect(dialog()!.textContent).toContain('Cabut token "Token a"?');
    expect(dialog()!.textContent).toContain("Skrip yang memakainya langsung berhenti bekerja.");
    const yes = button("Cabut token", dialog()!)!;
    act(() => {
      yes.click();
      yes.click();
    });
    await settle();
    expect(calls).toBe(1);
    list = [];
    await act(async () => answer());
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement?.textContent).toBe("Token API");
  });
});

describe("AdminTokens", () => {
  test("names the owner in the dialog and revokes through the admin endpoint", async () => {
    list = [token("a")];
    const paths: string[] = [];
    write = async (path) => void paths.push(path);
    await render(<AdminTokens />);
    expect(host.textContent).toContain("b@x.test");
    await click(button('Cabut token "Token a" milik Budi'));
    expect(dialog()!.textContent).toContain('Cabut token "Token a" milik Budi?');
    await click(button("Cabut token", dialog()!));
    expect(paths).toEqual(["/api/admin/tokens/a"]);
  });

  test("empty", async () => {
    await render(<AdminTokens />);
    expect(host.textContent).toContain("Belum ada token API di organisasi ini.");
  });
});
