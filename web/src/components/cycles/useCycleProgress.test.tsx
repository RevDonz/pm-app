import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { useCycleProgress } from "./useCycleData";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

function Probe() {
  useCycleProgress("p1", "2026-12-14", true);
  return null;
}

// Task moves made on the board happen while nothing invalidates this cache, so a page that shows progress must ask
// again when it opens, however fresh the cached answer looks.
test("progress is fetched again when a page that shows it is opened again", async () => {
  mocks.apiFetch.mockResolvedValue({ cycles: [], modules: [] });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
  const host = document.createElement("div");
  for (const visit of [1, 2]) {
    const root = createRoot(host);
    await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
    expect(mocks.apiFetch).toHaveBeenCalledTimes(visit);
    act(() => root.unmount());
  }
});
