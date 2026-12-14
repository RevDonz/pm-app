import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Notification } from "@/lib/types";
import InboxPage from "./page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const note = (id: string): Notification => ({
  id, item_id: "i" + id, item_key: "BIL-" + id, item_title: "Judul " + id, project_key: "BIL", kind: "assigned",
  actor_label: "Sari", data: {}, created_at: "2026-12-10T00:00:00Z", read_at: null, excerpt: null,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mocks.apiFetch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("load more sends the cursor, an empty last page ends the list without duplicates", async () => {
  mocks.apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("cursor=c1")) return { notifications: [], next_cursor: null };
    if (path.startsWith("/api/notifications?")) return { notifications: [note("1"), note("2")], next_cursor: "c1" };
    return {};
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <InboxPage />
      </QueryClientProvider>,
    );
  });
  const more = () => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Muat lebih banyak"));
  await vi.waitFor(() => expect(more()).toBeTruthy());
  await act(async () => more()!.click());
  const urls = mocks.apiFetch.mock.calls.map((c) => c[0] as string);
  expect(urls.filter((u) => u.includes("cursor=c1"))).toHaveLength(1);
  expect(urls.some((u) => u.includes("before="))).toBe(false);
  expect(more()).toBeUndefined();
  expect(host.textContent!.match(/Judul 1/g)).toHaveLength(1);
});

test("page notification row shows 'Budi menyebut Anda' and 'Tanpa judul' for a blank title", async () => {
  const pageNote = (id: string, over: Partial<Notification>): Notification => ({
    ...note(id), target: "page", item_id: "", item_key: "", item_title: "", page_id: "pg1", page_title: "", kind: "page_mentioned", actor_label: "Budi", ...over,
  });
  let unread = 4;
  const sent: unknown[] = [];
  mocks.apiFetch.mockImplementation(async (path: string, init?: { json?: { ids?: string[] } }) => {
    if (path.startsWith("/api/notifications?")) return { notifications: [pageNote("1", {}), note("2"), pageNote("3", { page_id: "pg2", page_title: "Rapat <Mingguan>" }), pageNote("4", {})], next_cursor: null };
    sent.push(init?.json);
    return { unread_count: --unread };
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <InboxPage />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => expect(host.querySelectorAll("h2")).toHaveLength(3));
  const groups = [...host.querySelectorAll<HTMLElement>("ul[aria-label=Notifikasi] > li")];
  expect(groups.map((g) => g.querySelector("h2")!.textContent)).toEqual(["Halaman Tanpa judul", "BIL-2Judul 2", "Halaman Rapat <Mingguan>"]);
  expect(groups.map((g) => g.querySelector("h2 svg") !== null)).toEqual([true, false, true]);
  expect(groups.map((g) => g.querySelectorAll("a").length)).toEqual([2, 1, 1]);
  expect(groups.map((g) => g.querySelector("a")!.getAttribute("href"))).toEqual(["/p/BIL/pages/pg1", "/p/BIL?item=BIL-2", "/p/BIL/pages/pg2"]);
  expect(groups[0].querySelector("a")!.textContent).toContain("Budi menyebut Anda");
  expect(groups[1].querySelector("a")!.textContent).toContain("Sari menugaskan Anda");

  // Opening one marks it read, by its id; its neighbour about the same page stays unread.
  const links = groups[0].querySelectorAll("a");
  links[0].addEventListener("click", (e) => e.preventDefault());
  await act(async () => links[0].click());
  expect(sent).toEqual([{ ids: ["1"] }]);
  expect(links[0].textContent).not.toContain("Belum dibaca");
  expect(links[1].textContent).toContain("Belum dibaca");
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Tandai semua dibaca")!.click());
  expect(sent[1]).toEqual({ all: true });
  expect(host.textContent).not.toContain("Belum dibaca");
});
