import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { toastBottom } from "@/components/ui/Snackbar";
import { dismissSnackbar, showSnackbar } from "@/lib/snackbar";
import { PaletteNotice } from "./PaletteProvider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const notice = () => document.querySelector("[data-palette-notice]") as HTMLElement;
const has = (el: HTMLElement, classes: string) => classes.split(" ").every((c) => el.classList.contains(c));

test("the palette's notice sits above a shown snackbar, and back down once it is gone (no stacking on phones)", () => {
  act(() => root.render(<PaletteNotice text="Tautan disalin." onDone={() => {}} />));
  expect(has(notice(), toastBottom(false))).toBe(true);
  act(() => showSnackbar({ text: "BIL-1 dibuka lagi." }));
  expect(has(notice(), toastBottom(true))).toBe(true);
  expect(has(notice(), toastBottom(false))).toBe(false);
  act(() => dismissSnackbar());
  expect(has(notice(), toastBottom(false))).toBe(true);
});
