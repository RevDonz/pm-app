import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PROTOCOL_VERSION, _resetProtocolForTests, setServerProtocol } from "@/lib/protocol";
import type { SocketStatus } from "@/lib/sync/socket";
import { SystemBar } from "./SystemBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A fake socket status store: the bar only reads the status and calls retryNow.
const sock = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const s = { status: "open" as SocketStatus, listeners, retryNow: vi.fn() };
  return s;
});
vi.mock("@/lib/sync/socket", () => ({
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
const realRect = HTMLElement.prototype.getBoundingClientRect;

beforeEach(() => {
  vi.useFakeTimers();
  sock.status = "open";
  sock.retryNow.mockReset();
  _resetProtocolForTests();
  // jsdom has no layout: the bar reports 24 px tall when it has content.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const h = this.hasAttribute("data-sysbar") && this.textContent ? 24 : 0;
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: h, width: 0, height: h, toJSON: () => ({}) } as DOMRect;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  HTMLElement.prototype.getBoundingClientRect = realRect;
  document.documentElement.style.removeProperty("--sysbar-h");
  vi.useRealTimers();
});

const bar = () => document.querySelector<HTMLElement>("[data-sysbar]")!;
const sysbarH = () => document.documentElement.style.getPropertyValue("--sysbar-h");
const button = (name: string) => [...bar().querySelectorAll("button")].find((b) => b.textContent?.trim() === name);

test("SystemBar sets --sysbar-h to 0px when hidden and to its height when shown", () => {
  act(() => root.render(<SystemBar />));
  expect(bar().getAttribute("role")).toBe("status");
  expect(bar().getAttribute("aria-live")).toBe("polite");
  expect(bar().textContent).toBe("");
  expect(sysbarH()).toBe("0px");

  // A drop shorter than 1.5 s shows nothing.
  setStatus("reconnecting");
  act(() => vi.advanceTimersByTime(1000));
  setStatus("open");
  expect(bar().textContent).toBe("");
  expect(document.body.textContent).not.toContain("Tersambung kembali.");

  setStatus("reconnecting");
  act(() => vi.advanceTimersByTime(1499));
  expect(bar().textContent).toBe("");
  act(() => vi.advanceTimersByTime(1));
  expect(bar().textContent).toContain("Menyambung ulang… Papan akan diperbarui otomatis.");
  expect(bar().className).toContain("bg-warning-bg");
  expect(sysbarH()).toBe("24px");

  // Back open: hidden at once, and screen readers hear that it recovered.
  setStatus("open");
  expect(bar().textContent).toBe("");
  expect(sysbarH()).toBe("0px");
  expect(document.body.textContent).toContain("Tersambung kembali.");
});

test("offline shows at once; back online but not yet open keeps a notice up until open", () => {
  act(() => root.render(<SystemBar />));
  setStatus("offline");
  expect(bar().textContent).toContain("Anda sedang offline. Papan diperbarui lagi saat koneksi kembali.");
  // The network is back and the socket reconnects: no 1.5 s gap, no false "Tersambung kembali.".
  setStatus("reconnecting");
  expect(bar().textContent).toContain("Menyambung ulang… Papan akan diperbarui otomatis.");
  expect(document.body.textContent).not.toContain("Tersambung kembali.");
  setStatus("open");
  expect(bar().textContent).toBe("");
  expect(document.body.textContent).toContain("Tersambung kembali.");
});

test("first load: a slow first connection shows nothing for 3 s", () => {
  sock.status = "connecting";
  act(() => root.render(<SystemBar />));
  act(() => vi.advanceTimersByTime(2999));
  expect(bar().textContent).toBe("");
  act(() => vi.advanceTimersByTime(1));
  expect(bar().textContent).toContain("Menyambung ulang…");
});

test("failing shows Coba lagi and Muat ulang; Coba lagi calls retryNow", () => {
  act(() => root.render(<SystemBar />));
  setStatus("failing");
  act(() => vi.advanceTimersByTime(1500));
  expect(bar().textContent).toContain("Belum bisa tersambung ke server. Papan mungkin belum terbaru.");
  expect(button("Muat ulang")).toBeDefined();
  act(() => button("Coba lagi")!.click());
  expect(sock.retryNow).toHaveBeenCalledTimes(1);
});

test("outdated shows the update text with Muat ulang", () => {
  act(() => root.render(<SystemBar />));
  expect(bar().textContent).toBe("");
  act(() => setServerProtocol(PROTOCOL_VERSION + 1));
  expect(bar().textContent).toContain(
    "Versi baru pm-app sudah tersedia. Muat ulang supaya semua fitur berjalan normal. Draf Anda tetap aman.",
  );
  expect(bar().className).toContain("bg-accent/15");
  expect(bar().className).toContain("text-accent-text");
  expect(button("Muat ulang")).toBeDefined();
  expect(button("Coba lagi")).toBeUndefined();
  expect(sysbarH()).toBe("24px");
});
