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
