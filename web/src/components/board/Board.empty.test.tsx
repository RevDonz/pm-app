import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Project, Status, StatusCategory } from "@/lib/types";
import { withProviders } from "@/components/testProviders";
import { Board } from "./Board";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const status = (id: string, name: string, category: StatusCategory, position: number): Status => ({ id, name, category, position, color: "#000" });
const statuses = [status("todo", "To Do", "unstarted", 1), status("done", "Done", "done", 2)];

let host: HTMLDivElement;
let root: Root;
let narrow = false;
beforeEach(() => {
  window.matchMedia = ((q: string) => ({ matches: narrow && q.includes("max-width"), addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  narrow = false;
});

test.each([
  ["desktop", false],
  ["phone", true],
])("%s: the empty-project card comes after the columns", (_name, phone) => {
  narrow = phone;
  act(() =>
    root.render(
      withProviders(
        <QueryClientProvider client={new QueryClient()}>
          <Board project={project} sync={new ProjectSync("p1", "u-me")} statuses={statuses} items={new Map()} members={[]} hrefFor={() => "#"} onQuickAdd={async () => null} quickAddDisabled={false} />
        </QueryClientProvider>,
      ),
    ),
  );
  const column = host.querySelector('[data-column-heading="todo"]')!;
  const card = host.querySelector("#empty-project-title")!;
  expect(card.textContent).toBe("Belum ada task");
  expect(column.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
