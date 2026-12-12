import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Inbox } from "lucide-react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EmptyState } from "./EmptyState";
import { LoadFailed } from "./LoadFailed";
import { Skeleton } from "./Skeleton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

test("LoadFailed: role alert, title, hint, 'Coba lagi' calls onRetry", () => {
  const onRetry = vi.fn();
  act(() => root.render(<LoadFailed title="Task tidak bisa dimuat." hint="Periksa koneksi Anda, lalu coba lagi." onRetry={onRetry} />));
  const alert = host.querySelector('[role="alert"]') as HTMLElement;
  expect(alert).not.toBeNull();
  const title = alert.querySelector("h2")!;
  expect(title.textContent).toBe("Task tidak bisa dimuat.");
  expect(title.className).toContain("font-semibold");
  expect(title.className).toContain("text-text");
  expect(alert.textContent).toContain("Periksa koneksi Anda, lalu coba lagi.");
  const button = alert.querySelector("button")!;
  expect(button.textContent).toBe("Coba lagi");
  expect(button.className).toContain("bg-surface"); // secondary
  act(() => button.click());
  expect(onRetry).toHaveBeenCalledTimes(1);

  // Without a hint: the title and the button only.
  act(() => root.render(<LoadFailed title="Siklus tidak bisa dimuat." onRetry={onRetry} />));
  expect(host.querySelectorAll('[role="alert"] p')).toHaveLength(0);
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Siklus tidak bisa dimuat.Coba lagi");
});

test("LoadFailed: `level` sets the title's heading level (h2 by default)", () => {
  act(() => root.render(<LoadFailed level={4} title="Status tidak bisa dimuat." onRetry={() => {}} />));
  expect(host.querySelector("h4")?.textContent).toBe("Status tidak bisa dimuat.");
  expect(host.querySelector("h2")).toBeNull();
  act(() => root.render(<LoadFailed level={3} title="Siklus tidak bisa dimuat." onRetry={() => {}} />));
  expect(host.querySelector("h3")?.textContent).toBe("Siklus tidak bisa dimuat.");
  act(() => root.render(<LoadFailed title="Task tidak bisa dimuat." onRetry={() => {}} />));
  expect(host.querySelector("h2")?.textContent).toBe("Task tidak bisa dimuat.");
});

test("EmptyState renders icon, text and the optional action", () => {
  act(() => root.render(<EmptyState icon={Inbox} text="Belum ada task bertenggat bulan ini." action={<button type="button">Tambah task</button>} />));
  const frame = host.firstElementChild as HTMLElement;
  expect(frame.className).toContain("border-dashed");
  expect(frame.className.split(" ")).toContain("border-border-strong");
  expect(frame.className.split(" ")).not.toContain("border-border");
  expect(frame.hasAttribute("role")).toBe(false);
  const icon = frame.querySelector("svg")!;
  expect(icon.getAttribute("aria-hidden")).toBe("true");
  expect(icon.getAttribute("class")).toContain("size-6");
  expect(icon.getAttribute("class")).toContain("text-muted");
  expect(frame.textContent).toContain("Belum ada task bertenggat bulan ini.");
  expect(frame.querySelector("button")?.textContent).toBe("Tambah task");

  act(() => root.render(<EmptyState icon={Inbox} text="Kosong." />));
  expect(host.querySelector("button")).toBeNull();
  // An async result (a list that just loaded empty) is announced.
  act(() => root.render(<EmptyState icon={Inbox} text="Arsip kosong." role="status" />));
  expect((host.firstElementChild as HTMLElement).getAttribute("role")).toBe("status");
});

test("Skeleton: muted pulse that stops for reduced motion, hidden from assistive tech", () => {
  act(() => root.render(<Skeleton className="h-4 w-24" />));
  const s = host.firstElementChild as HTMLElement;
  for (const c of ["bg-muted/20", "animate-pulse", "motion-reduce:animate-none", "h-4", "w-24"]) expect(s.className).toContain(c);
  // No default radius: cn() does not merge Tailwind classes, so the caller's rounded-* must be the only one.
  expect(s.className).not.toMatch(/\brounded/);
  expect(s.getAttribute("aria-hidden")).toBe("true");
});
