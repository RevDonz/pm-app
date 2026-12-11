import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { searchString } from "@/lib/filter";
import { ListSortControl, nextSortSearch, type ListSort, type ListSortUpdate } from "./ListView";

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

const select = () => host.querySelector("select") as HTMLSelectElement;
const toggleButton = () => host.querySelector("button") as HTMLButtonElement;

test("a toggle right after a new sort composes on the sort last written, not the rendered one (I1)", () => {
  // The page writes the URL at once; the rendered `sort` only follows in a later (transition) render.
  let url = new URLSearchParams("view=list&sort=updated_at&q=x");
  const rendered: ListSort = { key: "updated_at", dir: "asc" };
  const write = (u: ListSortUpdate) => {
    url = nextSortSearch(url, u);
  };
  act(() => root.render(<ListSortControl sort={rendered} onSortChange={write} compact />));

  // Pick "Dibuat", then toggle the direction with no re-render in between.
  act(() => {
    select().value = "created_at";
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(url.get("sort")).toBe("created_at");
  act(() => toggleButton().click());
  expect(url.get("sort")).toBe("-created_at");
  // Other params stay.
  expect(searchString(url)).toBe("view=list&sort=-created_at&q=x");
});

test("nextSortSearch: a plain sort replaces, null clears, an updater reads the URL's sort", () => {
  let url = new URLSearchParams("sort=-due");
  url = nextSortSearch(url, (latest) => latest && { key: latest.key, dir: latest.dir === "asc" ? "desc" : "asc" });
  expect(url.get("sort")).toBe("due");
  url = nextSortSearch(url, { key: "title", dir: "desc" });
  expect(url.get("sort")).toBe("-title");
  url = nextSortSearch(url, null);
  expect(url.has("sort")).toBe(false);
  // An unknown sort in the URL reads as none.
  expect(nextSortSearch(new URLSearchParams("sort=bogus"), (latest) => latest).has("sort")).toBe(false);
});
