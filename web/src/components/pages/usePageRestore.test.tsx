import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { PageMeta, Snapshot } from "@/lib/types";
import { usePageRestore } from "./usePageRestore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page: PageMeta = {
  id: "a", project_id: "p1", parent_id: null, title: "Anak", sort_key: "a0", version: 3, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u-me", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null,
};

test("a page restored to the top says why: its parent is in the trash, or public by now", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ page, moved_to_top: true }), { status: 200 })));
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project: { id: "p1" }, statuses: [], labels: [], members: [], items: [], pages: [{ ...page, id: "open", is_public: true }], seq: 1, protocol: 4 } as unknown as Snapshot);
  let restore!: ReturnType<typeof usePageRestore>;
  function Harness() {
    restore = usePageRestore(sync, "p1");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness />
      </QueryClientProvider>,
    ),
  );
  await act(async () => void (await restore({ ...page, parent_id: "gone" }, { say: false })));
  expect(getSnackbar()?.text).toBe('"Anak" dipulihkan ke tingkat atas karena induknya masih di Sampah.');
  act(() => dismissSnackbar());
  await act(async () => void (await restore({ ...page, parent_id: "open" }, { say: false })));
  expect(getSnackbar()?.text).toBe('"Anak" dipulihkan ke tingkat atas karena induknya kini publik.');
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
