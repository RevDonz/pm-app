import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/Tooltip";
import { LAYOUTS, type Layout } from "@/lib/layouts";
import { setSingleKeyShortcuts } from "@/lib/shortcuts";
import { LayoutSwitcher } from "./LayoutSwitcher";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

let host: HTMLDivElement;
let root: Root;
let width = 1440;

beforeEach(() => {
  window.matchMedia = ((q: string) => ({
    matches: q === "(min-width: 1440px)" ? width >= 1440 : q === "(max-width: 767px)" ? width < 768 : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  act(() => setSingleKeyShortcuts(true));
  document.body.innerHTML = "";
});

const hrefFor = (l: Layout) => `?view=${l}`;
// Pre-flight 3a F-3: the component is tested with all five; the page passes ENABLED_LAYOUTS.
const render = (layout: Layout, onPick?: (l: Layout) => void) =>
  act(() =>
    root.render(
      <TooltipProvider>
        <LayoutSwitcher layout={layout} hrefFor={hrefFor} onPick={onPick} enabled={LAYOUTS} phoneReadOnlyGantt />
      </TooltipProvider>,
    ),
  );
const nav = () => host.querySelector('nav[aria-label="Tata letak"]') as HTMLElement;
const links = () => [...nav().querySelectorAll("a")];

test("1440: five links with words; aria-current on the active one; nav named 'Tata letak'", () => {
  width = 1440;
  render("list");
  expect(nav()).not.toBeNull();
  expect(links().map((a) => a.textContent)).toEqual(["Papan", "Daftar", "Tabel", "Kalender", "Gantt"]);
  expect(links().map((a) => a.getAttribute("href"))).toEqual(LAYOUTS.map(hrefFor));
  expect(links().map((a) => a.getAttribute("aria-current"))).toEqual([null, "page", null, null, null]);
  // The active one is outlined too, so it does not rest on the tint alone.
  expect(links().map((a) => a.className.includes("ring-1 ring-inset ring-accent"))).toEqual([false, true, false, false, false]);
  // Words are visible, the icons decorate.
  for (const a of links()) {
    expect(a.querySelector("span")?.className ?? "").not.toContain("sr-only");
    expect(a.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  }
});

test("1024: icons only, accessible names are the words, tooltip 'Tabel (Spreadsheet) · G lalu S'", async () => {
  width = 1024;
  render("board");
  expect(links().map((a) => a.textContent)).toEqual(["Papan", "Daftar", "Tabel", "Kalender", "Gantt"]);
  for (const a of links()) expect(a.querySelector("span")?.className).toContain("sr-only");
  const tabel = links()[2];
  await act(async () => tabel.focus());
  expect(document.body.textContent).toContain("Tabel (Spreadsheet) · G lalu S");
  await act(async () => links()[4].focus());
  expect(document.body.textContent).toContain("Gantt · G lalu J");
});

test("1280: still icons only, so five layouts keep the toolbar at two rows; words start at 1440", () => {
  width = 1280;
  render("board");
  for (const a of links()) expect(a.querySelector("span")?.className).toContain("sr-only");
});

test("the tooltip drops the G hint when 'Pintasan satu tombol' is off", async () => {
  width = 1024;
  act(() => setSingleKeyShortcuts(false));
  render("board");
  await act(async () => links()[2].focus());
  expect(document.body.textContent).toContain("Tabel (Spreadsheet)");
  expect(document.body.textContent).not.toContain("G lalu");
});

test("390: one 44 px button opens the 'Tata letak' menu; Gantt item reads 'Gantt (hanya lihat)'", async () => {
  width = 390;
  const onPick = vi.fn();
  render("calendar", onPick);
  expect(links()).toHaveLength(0);
  const buttons = nav().querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  const button = buttons[0];
  expect(button.className).toContain("size-11");
  expect(button.getAttribute("aria-label")).toBe("Tata letak: Kalender");
  await act(async () => {
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const menu = document.querySelector('[role="menu"][aria-label="Tata letak"]') as HTMLElement;
  expect(menu).not.toBeNull();
  // Named exactly "Tata letak": Radix would name it after the button ("Tata letak: Kalender"). The same words show on top.
  expect(menu.hasAttribute("aria-labelledby")).toBe(false);
  expect(menu.firstElementChild?.textContent).toBe("Tata letak");
  const items = [...menu.querySelectorAll('[role="menuitemradio"]')];
  expect(items.map((i) => i.textContent)).toEqual(["Papan", "Daftar", "Tabel", "Kalender", "Gantt (hanya lihat)"]);
  expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["false", "false", "false", "true", "false"]);
  await act(async () => (items[1] as HTMLElement).click());
  expect(onPick).toHaveBeenCalledWith("list");
});

test("only the enabled layouts are offered", () => {
  width = 1440;
  act(() =>
    root.render(
      <TooltipProvider>
        <LayoutSwitcher layout="board" hrefFor={hrefFor} enabled={["board", "list"]} />
      </TooltipProvider>,
    ),
  );
  expect(links().map((a) => a.textContent)).toEqual(["Papan", "Daftar"]);
});

test("390 without onPick: a choice goes through the router, replacing the URL", async () => {
  width = 390;
  render("board");
  const button = nav().querySelector("button")!;
  await act(async () => {
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => (document.querySelectorAll('[role="menuitemradio"]')[1] as HTMLElement).click());
  expect(router.replace).toHaveBeenCalledWith("?view=list", { scroll: false });
});
