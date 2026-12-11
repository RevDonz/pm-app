import * as Menu from "@radix-ui/react-dropdown-menu";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SnoozeMenu } from "./SnoozeMenu";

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

const render = (inline: boolean) =>
  act(() =>
    root.render(
      <Menu.Root open modal={false}>
        <Menu.Trigger>⋯</Menu.Trigger>
        <Menu.Portal>
          <Menu.Content>
            <SnoozeMenu onSnooze={() => {}} onPickDate={() => {}} inline={inline} />
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>,
    ),
  );

/** The rows of `menu` in order: "sep" for a separator, else the item's text. */
const rows = (menu: Element) =>
  [...menu.querySelectorAll('[role="separator"], [role="menuitem"]')].map((el) => (el.getAttribute("role") === "separator" ? "sep" : (el.textContent ?? "").replace(/(Besok|Senin depan|1 bulan lagi).*/, "$1")));

test("the Tunda submenu sets Pilih tanggal… apart from the presets with a separator", async () => {
  render(false);
  const trigger = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("Tunda")) as HTMLElement;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  const sub = document.querySelector('[role="menu"][aria-label="Tunda sampai…"]') as HTMLElement;
  expect(sub).not.toBeNull();
  expect(rows(sub)).toEqual(["Besok", "Senin depan", "1 bulan lagi", "sep", "Pilih tanggal…"]);
});

test("the phone group keeps one separator, above its label", () => {
  render(true);
  const group = document.querySelector('[role="group"][aria-label="Tunda sampai…"]') as HTMLElement;
  expect(rows(group)).toEqual(["sep", "Besok", "Senin depan", "1 bulan lagi", "Pilih tanggal…"]);
});
