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
const route = vi.hoisted(() => ({ path: "/p/BIL" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.path }));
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
  route.path = "/p/BIL";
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
  expect(bar().textContent).toContain("Menyambung ulang… Data akan diperbarui otomatis.");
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
  expect(bar().textContent).toContain("Anda sedang offline. Data diperbarui lagi saat koneksi kembali.");
  // The network is back and the socket reconnects: no 1.5 s gap, no false "Tersambung kembali.".
  setStatus("reconnecting");
  expect(bar().textContent).toContain("Menyambung ulang… Data akan diperbarui otomatis.");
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
  expect(bar().textContent).toContain("Belum bisa tersambung ke server. Data mungkin belum terbaru.");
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

test("failing on a phone: the buttons get their own row under the text; on desktop they fill the 24 px strip", () => {
  act(() => root.render(<SystemBar />));
  setStatus("failing");
  act(() => vi.advanceTimersByTime(1500));
  const actions = bar().querySelector<HTMLElement>("[data-sysbar-actions]")!;
  // 360 px phone: text on row 1 (it may wrap), both buttons on one row below it.
  expect(actions.className.split(/\s+/)).toContain("max-md:basis-full");
  expect([...actions.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Coba lagi", "Muat ulang"]);
  expect(actions.contains(bar().querySelector("p"))).toBe(false);
  for (const b of actions.querySelectorAll("button")) {
    const c = b.className.split(/\s+/);
    expect(c).toEqual(expect.arrayContaining(["min-h-11", "md:h-6", "md:min-h-0", "md:px-1.5"])); // 44 px phone, 24 px desktop targets
    expect(c).not.toContain("md:h-5");
    // Visible focus inside the coloured strip (important: the global :focus-visible rule is unlayered).
    expect(c).toEqual(expect.arrayContaining(["focus-visible:outline-2", "focus-visible:outline-current!", "focus-visible:-outline-offset-2!"]));
  }
  // Desktop strip: a 1 px line under it without growing past 24 px (inset shadow, not a border).
  expect(bar().className).toContain("md:h-6");
  expect(bar().className).toMatch(/md:shadow-\[inset_0_-1px_0_/);
  expect(bar().className).not.toContain("md:border-b");
});

test("outdated on desktop shows the short copy; the full copy stays for screen readers, the tooltip and phones", () => {
  act(() => root.render(<SystemBar />));
  act(() => setServerProtocol(PROTOCOL_VERSION + 1));
  const long = "Versi baru pm-app sudah tersedia. Muat ulang supaya semua fitur berjalan normal. Draf Anda tetap aman.";
  const short = "Versi baru tersedia. Muat ulang; draf Anda tetap aman.";
  const p = bar().querySelector("p")!;
  expect(p.title).toBe(long);
  const full = [...p.querySelectorAll("span")].find((s) => s.textContent === long)!;
  const brief = [...p.querySelectorAll("span")].find((s) => s.textContent === short)!;
  expect(full.className.split(/\s+/)).toContain("md:sr-only"); // visible on phones, read on desktop
  expect(brief.getAttribute("aria-hidden")).toBe("true");
  expect(brief.className.split(/\s+/)).toEqual(expect.arrayContaining(["hidden", "md:inline"]));
});

test("system bar: no reconnecting bar on the editor route, nor its 'Tersambung kembali.'; offline still shows", () => {
  route.path = "/p/BIL/pages/01937a2c-1b2c-7d3e-8f40-000000000001";
  act(() => root.render(<SystemBar />));
  setStatus("reconnecting");
  act(() => vi.advanceTimersByTime(60_000));
  expect(bar().textContent).toBe("");
  expect(sysbarH()).toBe("0px");
  setStatus("failing");
  expect(bar().textContent).toBe("");
  // Leaving the editor while the connection is still away: the bar is back at once.
  route.path = "/p/BIL";
  act(() => root.render(<SystemBar />));
  expect(bar().textContent).toContain("Belum bisa tersambung ke server. Data mungkin belum terbaru.");
  route.path = "/p/BIL/pages/01937a2c-1b2c-7d3e-8f40-000000000001";
  act(() => root.render(<SystemBar />));
  expect(bar().textContent).toBe("");
  expect(document.body.textContent).not.toContain("Tersambung kembali.");
  setStatus("offline");
  expect(bar().textContent).toContain("Anda sedang offline. Data diperbarui lagi saat koneksi kembali.");
});
