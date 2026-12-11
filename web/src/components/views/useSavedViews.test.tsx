import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { SavedView } from "@/lib/types";
import { pickViewOnPage, useSavedViews } from "./useSavedViews";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  window.history.replaceState(null, "", "/p/BIL?item=BIL-3&q=lama");
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const view: SavedView = {
  id: "v1", project_id: "p1", scope: "shared", owner_user_id: "u", name: "Bug saya",
  filter: { v: 1, filters: { type: ["bug"] } }, layout: "list", sort: { key: "due", dir: "desc" },
  version: 1, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", updated_by: null,
};

function Page() {
  useSavedViews({
    projectId: "p1", meId: "u", defaultLayout: "board", archived: false, fase2: false, shared: new Map([[view.id, view]]),
    searchKey: "item=BIL-3&q=lama", pathname: "/p/BIL", members: [], labels: [], statuses: [], cycles: [], modules: [],
  });
  return null;
}

test("the palette applies a view through the project page's own pick: history, not a server round trip (M8)", () => {
  // Not on the project page: nothing to pick through (the palette navigates instead).
  expect(pickViewOnPage("p1", view)).toBe(false);

  const qc = new QueryClient();
  act(() => root.render(<QueryClientProvider client={qc}><Page /></QueryClientProvider>));
  const before = window.history.length;
  expect(pickViewOnPage("p1", view)).toBe(true);
  // A history entry (Back returns to the filter before), the view's filter, layout and sort, the open task kept.
  expect(window.history.length).toBe(before + 1);
  const q = new URLSearchParams(window.location.search);
  expect(window.location.pathname).toBe("/p/BIL");
  expect(q.get("sv")).toBe("v1");
  expect(q.get("view")).toBe("list");
  expect(q.get("sort")).toBe("-due");
  expect(q.get("item")).toBe("BIL-3");
  expect(q.get("q")).toBeNull();
  // Another project's page does not take it.
  expect(pickViewOnPage("p2", view)).toBe(false);

  act(() => root.unmount());
  root = createRoot(host);
  expect(pickViewOnPage("p1", view)).toBe(false);
});
