import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { lookupQueryKey } from "@/lib/search";
import type { Item } from "@/lib/types";
import { usePaletteTask } from "./PaletteProvider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const it1 = { id: "i1", key: "BIL-1", project_id: "p1", intake_state: null } as unknown as Item;
const declined = { id: "i9", key: "BIL-9", project_id: "p1", intake_state: "declined" } as unknown as Item;
const ref = { id: "p1", key: "BIL", name: "Billing", emoji: "💳" };

test("the palette's task: the store's copy, else a declined request from the panel's lookup entry; it never asks the api itself (round 2)", async () => {
  const qc = new QueryClient();
  let got: Item | null = null;
  function Probe({ items, itemKey }: { items: Map<string, Item>; itemKey: string | null }) {
    got = usePaletteTask(items, new Map(), itemKey, "p1");
    return null;
  }
  const render = (items: Map<string, Item>, itemKey: string | null) =>
    act(() => root.render(<QueryClientProvider client={qc}><Probe items={items} itemKey={itemKey} /></QueryClientProvider>));

  render(new Map([["i1", it1]]), "BIL-1");
  expect(got).toBe(it1);
  // The task leaves the store optimistically (archive, delete, accept): no lookup GET from the palette.
  render(new Map(), "BIL-1");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(got).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();

  // A declined request the panel looked up: found in the cache, still without a request of its own.
  render(new Map(), "BIL-9");
  expect(got).toBeNull();
  await act(async () => {
    qc.setQueryData(lookupQueryKey("BIL-9"), { item: declined, project: ref });
    await new Promise((r) => setTimeout(r, 5)); // TanStack notifies observers on the next tick
  });
  expect(got).toBe(declined);
  // Another project's copy, or a request that is not declined: not the palette's task here.
  await act(async () => {
    qc.setQueryData(lookupQueryKey("BIL-9"), { item: { ...declined, intake_state: "pending" }, project: ref });
    await new Promise((r) => setTimeout(r, 5));
  });
  expect(got).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();

  // An archived task open from the Arsip page (round 3): found too; the commands then offer only "Salin tautan task".
  await act(async () => {
    qc.setQueryData(lookupQueryKey("BIL-9"), { item: { ...declined, intake_state: null, archived_at: "2026-12-10T00:00:00Z" }, project: ref });
    await new Promise((r) => setTimeout(r, 5));
  });
  expect(got).toMatchObject({ key: "BIL-9", archived_at: "2026-12-10T00:00:00Z" });
  // Another project's copy: not the palette's task here.
  await act(async () => {
    qc.setQueryData(lookupQueryKey("BIL-9"), { item: { ...declined, archived_at: "2026-12-10T00:00:00Z" }, project: { ...ref, id: "p2" } });
    await new Promise((r) => setTimeout(r, 5));
  });
  expect(got).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});
