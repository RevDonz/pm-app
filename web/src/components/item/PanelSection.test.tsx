import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Activity } from "./Activity";
import { PanelSection } from "./PanelSection";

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
  host.remove();
});

const head = () => host.querySelector<HTMLButtonElement>("h3 button")!;

test("a section header is a disclosure: aria-controls only points at a body that is rendered", () => {
  const onToggle = vi.fn();
  act(() => root.render(<PanelSection title="Komentar" count={3} open={false} onToggle={onToggle}><p>isi</p></PanelSection>));
  expect(head().getAttribute("aria-expanded")).toBe("false");
  expect(head().textContent).toBe("Komentar · 3");
  // Kept mounted (a draft survives folding): hidden, and still controlled.
  const body = document.getElementById(head().getAttribute("aria-controls")!)!;
  expect(body.hidden).toBe(true);
  expect(body.textContent).toBe("isi");
  act(() => head().click());
  expect(onToggle).toHaveBeenCalledTimes(1);

  // Not kept mounted and folded: no body, so no aria-controls.
  act(() => root.render(<PanelSection title="Aktivitas" open={false} onToggle={onToggle} keepMounted={false}><p>isi</p></PanelSection>));
  expect(head().hasAttribute("aria-controls")).toBe(false);
  expect(host.textContent).not.toContain("isi");
  act(() => root.render(<PanelSection title="Aktivitas" open onToggle={onToggle} keepMounted={false}><p>isi</p></PanelSection>));
  expect(document.getElementById(head().getAttribute("aria-controls")!)?.textContent).toBe("isi");
});

test("an empty section is one '+ Tambah …' row", () => {
  const add = vi.fn();
  act(() => root.render(<PanelSection title="Sub-task" open={false} onToggle={() => {}} emptyAction={{ label: "Tambah sub-task", onClick: add }} />));
  const buttons = host.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0].textContent).toBe("Tambah sub-task");
  expect(host.querySelector("h3")?.textContent).toBe("Sub-task"); // still a named section for screen readers
  act(() => buttons[0].click());
  expect(add).toHaveBeenCalledTimes(1);
});

test("Activity says it waits for the connection instead of 'Memuat aktivitas…' forever", () => {
  const ctx = { members: [], statuses: [], labels: [] };
  act(() => root.render(<Activity rows={[]} ctx={ctx} loading unavailable="Anda sedang offline. Aktivitas akan dimuat saat koneksi kembali." bare />));
  expect(host.textContent).toBe("Anda sedang offline. Aktivitas akan dimuat saat koneksi kembali.");
  act(() => root.render(<Activity rows={[]} ctx={ctx} loading bare />));
  expect(host.textContent).toBe("Memuat aktivitas…");
});
