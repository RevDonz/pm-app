import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuditSettings } from "./AuditSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), search: "", phone: false }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(mocks.search) }));

const ev = (id: string, over: Record<string, unknown> = {}) => ({
  id, at: "2026-12-17T03:00:00Z", source: "audit", actor_user_id: "u1", actor: "Andi", action: "member.role_changed",
  label: "Peran diubah", detail: "member → admin", target: { type: "user", id: "u2", label: "Budi", live: false }, ...over,
});
const email = (id: string, over: Record<string, unknown> = {}) => ({
  id, at: "2026-12-17T03:00:00Z", sent_at: null, kind: "invite", to: "budi@x.test", subject: "Undangan Flow", status: "failed",
  attempts: 3, last_error: "smtp: 550 mailbox unavailable", task_id: "t1", task_key: "AUD-1", task_title: "Judul", project_key: "AUD", ...over,
});

let host: HTMLDivElement;
let root: Root;
let calls: string[];
beforeEach(() => {
  calls = [];
  mocks.search = "";
  mocks.phone = false;
  window.matchMedia = ((q: string) => ({ matches: mocks.phone && q.includes("max-width"), addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  mocks.apiFetch.mockReset().mockImplementation(async (path: string) => {
    calls.push(path);
    if (path === "/api/users") return [{ id: "u1", name: "Andi" }];
    if (path.startsWith("/api/admin/audit/events")) {
      return path.includes("cursor=c1")
        ? { events: [ev("e3", { label: "Task dibuat", action: "task.created", source: "task", target: { type: "task", id: "i1", label: "Judul", project_key: "AUD", item_key: "AUD-1", live: true } })], next_cursor: null }
        : { events: [ev("e1"), ev("e2", { actor: "=HYPERLINK(x)" })], next_cursor: "c1" };
    }
    if (path.startsWith("/api/admin/audit/emails")) return { emails: [email("m1"), email("m2", { status: "sent", last_error: "", task_id: null, task_key: "" })], next_cursor: null };
    throw new Error(`unexpected ${path}`);
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuditSettings />
      </QueryClientProvider>,
    );
    await new Promise((r) => setTimeout(r, 10));
  });
  await later();
}
const later = () => act(async () => new Promise((r) => setTimeout(r, 30)));
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!;
const csv = () => host.querySelector<HTMLAnchorElement>('a[download]')!.getAttribute("href");

describe("Aktivitas", () => {
  test("lists newest first with an Indonesian label, who, and the target; more loads on request", async () => {
    await render();
    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Peran diubah");
    expect(rows[0].textContent).toContain("member → admin");
    expect(rows[0].textContent).toContain("Andi");
    expect(rows[0].textContent).toContain("WIB");
    expect(rows[1].textContent).toContain("=HYPERLINK(x)"); // text, never a formula
    await act(async () => button("Muat lagi").click());
    await later();
    expect(host.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(calls.at(-1)).toContain("cursor=c1");
    expect(host.querySelector("tbody a")?.getAttribute("href")).toBe("/p/AUD?item=AUD-1");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Muat lagi")).toBe(false);
  });

  test("a filter is sent when applied, and the CSV link carries it", async () => {
    await render();
    expect(csv()).toBe("/api/admin/audit/events.csv");
    const group = host.querySelector<HTMLSelectElement>("#audit-jenis-aksi")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(group, "auth");
      group.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(calls.filter((c) => c.includes("group=auth"))).toHaveLength(0); // not before Terapkan
    await act(async () => button("Terapkan").click());
    await later();
    expect(calls.at(-1)).toBe("/api/admin/audit/events?group=auth");
    expect(csv()).toBe("/api/admin/audit/events.csv?group=auth");
  });

  test("an empty answer and a failure say so", async () => {
    let down = false;
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/api/users") return [];
      if (down) throw new Error("down");
      return { events: [], next_cursor: null };
    });
    await render();
    expect(host.textContent).toContain("Tidak ada aktivitas yang cocok.");
    down = true;
    const q = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(q, "x");
      q.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Terapkan").click());
    await later();
    expect(host.textContent).toContain("Log audit tidak bisa dimuat.");
  });

  test("phones get cards, not a table", async () => {
    mocks.phone = true;
    await render();
    expect(host.querySelector("table")).toBeNull();
    expect(host.querySelectorAll('ul[aria-label="Aktivitas"] > li')).toHaveLength(2);
  });
});

describe("Email keluar", () => {
  test("shows status in words with the last error, links the task, and never a body", async () => {
    mocks.search = "view=email";
    await render();
    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Undangan");
    expect(rows[0].textContent).toContain("budi@x.test");
    expect(rows[0].textContent).toContain("Gagal");
    expect(rows[0].textContent).toContain("smtp: 550 mailbox unavailable");
    expect(rows[0].querySelector("a")?.getAttribute("href")).toBe("/p/AUD?item=AUD-1");
    expect(rows[1].textContent).toContain("Terkirim");
    expect(rows[1].querySelector("a")).toBeNull();
    expect(csv()).toBe("/api/admin/audit/emails.csv");
    expect(calls.every((c) => !c.includes("events"))).toBe(true);
  });

  test("the sub-tab links keep the settings tab", async () => {
    await render();
    const links = [...host.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Bagian audit"] a')];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/settings?tab=audit", "/settings?tab=audit&view=email"]);
    expect(links[0].getAttribute("aria-current")).toBe("page");
  });
});
