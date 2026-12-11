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
beforeEach(() => {
  vi.useFakeTimers();
  sock.status = "open";
  sock.retryNow.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

test("ItemPanel repeats the system notice in a hidden live region inside the sheet", () => {
  // No such item: the sheet shows "Task tidak ditemukan", the announcer is there regardless.
  const project = { items: new Map() } as unknown as ReturnType<typeof useProject>;
  const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
  act(() =>
    root.render(
      <UserProvider value={me}>
        <ItemPanel itemKey="BIL-404" project={project} onClose={() => {}} onOpenKey={() => {}} />
      </UserProvider>,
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
