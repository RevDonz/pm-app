import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SocketStatus } from "@/lib/sync/socket";
import type { useProject } from "@/lib/sync/useProject";
import { SYS_TEXT } from "@/lib/sysbar";
import { UserProvider } from "@/lib/user-context";
import type { User } from "@/lib/types";
import { ItemPanel, SysFailingRow } from "./ItemPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sock = vi.hoisted(() => ({ status: "open" as string, listeners: new Set<() => void>(), retryNow: vi.fn() }));
vi.mock("@/lib/sync/socket", async (orig) => ({
  ...(await orig<typeof import("@/lib/sync/socket")>()),
  getSocketStatus: () => sock.status,
  subscribeSocketStatus: (l: () => void) => {
    sock.listeners.add(l);
    return () => sock.listeners.delete(l);
  },
  retryNow: sock.retryNow,
}));
function setStatus(s: SocketStatus) {
  act(() => {
    sock.status = s;
    sock.listeners.forEach((l) => l());
  });
}

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const notFound = () =>
  new Response(JSON.stringify({ error: { code: "item_not_found", message: "Task tidak ditemukan" } }), { status: 404, headers: { "Content-Type": "application/json" } });
beforeEach(() => {
  vi.useFakeTimers();
  qc = new QueryClient();
  vi.stubGlobal("fetch", vi.fn(async () => notFound()));
  sock.status = "open";
  sock.retryNow.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("ItemPanel repeats the system notice in a hidden live region inside the sheet", () => {
  // No such item: the sheet shows "Task tidak ditemukan", the announcer is there regardless.
  const project = { items: new Map() } as unknown as ReturnType<typeof useProject>;
  const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>
          <ItemPanel itemKey="BIL-404" project={project} onClose={() => {}} onOpenKey={() => {}} />
        </UserProvider>
      </QueryClientProvider>,
    ),
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  const region = [...dialog.querySelectorAll('[role="status"].sr-only')][0] as HTMLElement;
  expect(region).toBeDefined();
  expect(region.textContent).toBe("");

  setStatus("reconnecting");
  act(() => vi.advanceTimersByTime(1500));
  expect(region.textContent).toBe(SYS_TEXT.reconnecting);

  setStatus("open");
  expect(region.textContent).toBe("Tersambung kembali.");
});

test("a key that is not on the board is looked up; the api's 404 says 'Task tidak ditemukan.' and nothing enters the store", async () => {
  const project = { items: new Map(), project: { id: "p1", key: "BIL" } } as unknown as ReturnType<typeof useProject>;
  const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>
          <ItemPanel itemKey="BIL-404" project={project} onClose={() => {}} onOpenKey={() => {}} />
        </UserProvider>
      </QueryClientProvider>,
    ),
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Memuat task…");
  for (let i = 0; i < 5; i++) await act(async () => await vi.advanceTimersByTimeAsync(0));
  expect(vi.mocked(fetch).mock.calls[0][0]).toBe("/api/items/lookup?key=BIL-404");
  expect(dialog.textContent).toContain("Task tidak ditemukan.");
  expect(project.items.size).toBe(0);
});

test("the failing row in the panel shows the failing text and Coba lagi calls retryNow", () => {
  act(() => root.render(<SysFailingRow />));
  expect(host.textContent).toBe("");
  setStatus("failing");
  act(() => vi.advanceTimersByTime(1500));
  expect(host.textContent).toContain(SYS_TEXT.failing);
  const retry = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Coba lagi")!;
  act(() => retry.click());
  expect(sock.retryNow).toHaveBeenCalledTimes(1);

  setStatus("open");
  expect(host.textContent).toBe("");
});
