import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { useModuleColumn } from "@/lib/modules";
import type { Module } from "@/lib/types";
import { ModuleChips, ModuleColumnToggle } from "./ModuleChips";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const mod = (id: string, name: string): Module => ({
  id,
  project_id: "p",
  name,
  description: null,
  lead_user_id: null,
  start_date: null,
  target_date: null,
  version: 1,
  created_at: "2026-12-01T00:00:00Z",
});
const modules = new Map([mod("m1", "Web"), mod("m2", "API"), mod("m3", "Billing")].map((m) => [m.id, m]));

test("module chips: names by name, two then +N; an unknown id is skipped; none is a dash", () => {
  act(() => root.render(<ModuleChips ids={["m1", "gone", "m2", "m3"]} modules={modules} />));
  const chips = [...host.querySelectorAll("[data-meta='modules'] > span")].map((c) => c.textContent);
  expect(chips).toEqual(["API", "Billing", "+1"]);
  expect(host.querySelector("[role='img']")?.getAttribute("aria-label")).toBe("dan 1 modul lain: Web");
  // The desktop column shows one name.
  act(() => root.render(<ModuleChips ids={["m1", "m2", "m3"]} modules={modules} max={1} />));
  expect([...host.querySelectorAll("[data-meta='modules'] > span")].map((c) => c.textContent)).toEqual(["API", "+2"]);
  expect(host.querySelector("[role='img']")?.getAttribute("aria-label")).toBe("dan 2 modul lain: Billing, Web");
  act(() => root.render(<ModuleChips ids={undefined} modules={modules} />));
  expect(host.textContent).toBe("–");
});

test("Kolom Modul: the choice is kept on this device and shared by every list", () => {
  function Probe() {
    const [on, set] = useModuleColumn();
    return (
      <>
        <ModuleColumnToggle on={on} onChange={set} />
        <span data-other>{on ? "on" : "off"}</span>
      </>
    );
  }
  act(() => root.render(<Probe />));
  const button = host.querySelector("button")!;
  expect(button.getAttribute("aria-pressed")).toBe("false");
  act(() => button.click());
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector("[data-other]")?.textContent).toBe("on");
  expect(localStorage.getItem("pm-list-modules")).toBe("1");
  act(() => button.click());
  expect(localStorage.getItem("pm-list-modules")).toBeNull();
});
