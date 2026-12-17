import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project, Snapshot, Status } from "@/lib/types";
import { RelationsSection } from "./RelationsSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const statuses: Status[] = [{ id: "s1", name: "To Do", category: "unstarted", color: "#000", position: 1 } as unknown as Status];

function item(n: number, title: string): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `TK-${n}`, type: "task", title, status_id: "s1", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
  };
}

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let qc: QueryClient;
beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient();
  sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items: [item(1, "Kasir offline"), item(2, "Cetak struk")], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function Harness() {
  // Re-renders with the store, like the panel does.
  const st = sync.getState();
  return (
    <RelationsSection
      item={st.items.get("i1")!}
      project={{ id: "p1", key: "TK", name: "Toko", emoji: "" }}
      items={st.items}
      relations={st.relations}
      statuses={statuses}
      sync={sync}
      open
      onToggle={() => {}}
      writable
      disabled={false}
    />
  );
}

function render() {
  const draw = () =>
    root.render(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );
  act(draw);
  sync.subscribe(() => act(draw));
}

test("the first relation refused by the api: the popover stays open with the api's message (the section's switch to its full form keeps it)", async () => {
  let answer!: (r: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      url.startsWith("/api/search?")
        ? Promise.resolve(new Response(JSON.stringify({ results: [] }), { headers: { "Content-Type": "application/json" } }))
        : new Promise<Response>((r) => {
            answer = r;
          }),
    ),
  );
  render();
  const trigger = [...host.querySelectorAll("button")].find((b) => b.textContent === "Tambah relasi")!;
  act(() => trigger.click());
  const combo = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  expect(combo).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(combo, "struk");
    combo.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const option = document.querySelector<HTMLElement>('[data-task-option="TK-2"]')!;
  act(() => option.click());

  // Optimistic: the row is there, so the section is in its full form now.
  expect(host.querySelector('[data-relation-row="i2"]')).not.toBeNull();
  expect(document.querySelector('[role="combobox"]')?.getAttribute("readonly")).not.toBeNull();

  await act(async () => {
    answer(new Response(JSON.stringify({ error: { code: "invalid_relation", message: "Relasi hanya antar-task aktif di proyek yang sama." } }), { status: 422, headers: { "Content-Type": "application/json" } }));
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

  // Rolled back (one row again), and the refusal is in the still-open popover, with the typed text kept.
  expect(host.querySelector('[data-relation-row="i2"]')).toBeNull();
  const alert = document.querySelector('[role="dialog"] [role="alert"]');
  expect(alert?.textContent).toBe("Relasi hanya antar-task aktif di proyek yang sama.");
  const again = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  expect(again.value).toBe("struk");
  expect(again.readOnly).toBe(false);
});
