import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { CardMeta } from "@/lib/subtasks";
import type { Item, Member, Status } from "@/lib/types";
import { Card, CardPreview } from "./Card";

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

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "bug", title: "Tombol bayar", status_id: "s-todo", priority: "high", sort_key: "a0",
    due_date: "2026-12-24", assignee_ids: ["u1"], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", estimate_points: 3, attachment_count: 4, ...over,
  };
}

const members = new Map<string, Member>([["u1", { id: "u1", name: "Rina Dewi", handle: "rina", avatar_color: "#5b4cf0", role: "member" }]]);
const full: CardMeta = { blocked: true, progress: { done: 2, total: 5, label: "2/5 selesai" }, parentKey: "BIL-3" };

const metaOrder = () => [...host.querySelectorAll<HTMLElement>("[data-meta]")].map((el) => el.dataset.meta);

test("card meta order is type · priority · Diblokir · points · sub-tasks · attachments · due · avatars; each chip has text or aria-label", () => {
  act(() => root.render(<CardPreview item={item()} category="unstarted" members={members} now={0} meta={full} />));
  expect(metaOrder()).toEqual(["type", "priority", "blocked", "points", "subtasks", "attachments", "due", "avatars"]);
  for (const el of host.querySelectorAll<HTMLElement>("[data-meta]")) {
    const named = (el.textContent ?? "").trim() !== "" || !!el.getAttribute("aria-label");
    expect(named, `chip ${el.dataset.meta} has text or an aria-label`).toBe(true);
  }
  // Short on screen, whole for screen readers.
  const chip = (m: string) => host.querySelector<HTMLElement>(`[data-meta="${m}"]`)!;
  const said = (m: string) => [chip(m).textContent, chip(m).getAttribute("aria-label")];
  expect(said("points")).toEqual(["3", "Estimasi 3 poin"]);
  expect(said("subtasks")).toEqual(["2/5", "Sub-task 2/5 selesai"]);
  expect(said("attachments")).toEqual(["4", "4 lampiran"]);
  expect(said("due")).toEqual(["24 Des", "Tenggat 24 Des 2026"]);
  expect(chip("subtasks").querySelector("svg.lucide-list-tree")).not.toBeNull();
  expect(chip("attachments").querySelector("svg.lucide-paperclip")).not.toBeNull();
  // The sub-task line names its parent.
  expect(host.querySelector("[data-parent-line]")?.textContent).toBe("↳ Sub-task dari BIL-3"); // "↳ " is hidden from screen readers

  // Nothing to show: no chips beyond the type.
  act(() =>
    root.render(
      <CardPreview item={item({ type: "task", priority: "none", due_date: null, assignee_ids: [], estimate_points: undefined, attachment_count: undefined })} category="unstarted" members={members} now={0} />,
    ),
  );
  expect(metaOrder()).toEqual(["type"]);
  expect(host.querySelector("[data-parent-line]")).toBeNull();

  // Zero points is an estimate too; zero attachments is not shown.
  act(() => root.render(<CardPreview item={item({ estimate_points: 0, attachment_count: 0 })} category="unstarted" members={members} now={0} />));
  expect(metaOrder()).toContain("points");
  expect(metaOrder()).not.toContain("attachments");

  // Every child cancelled: the chip says so.
  act(() =>
    root.render(<CardPreview item={item()} category="unstarted" members={members} now={0} meta={{ blocked: false, progress: { done: 0, total: 0, label: "Semua dibatalkan" }, parentKey: null }} />),
  );
  const sub = host.querySelector<HTMLElement>('[data-meta="subtasks"]')!;
  expect([sub.textContent, sub.getAttribute("aria-label")]).toEqual(["Dibatalkan", "Sub-task: Semua dibatalkan"]);
});

test("Diblokir only while a blocks relation comes from a task not in Done/Dibatalkan; it is an outline chip with the Ban icon", () => {
  const statuses: Status[] = [{ id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" }];
  const render = (meta?: CardMeta) =>
    act(() =>
      root.render(
        <DndContext>
          <SortableContext items={["i1"]}>
            <ul>
              <Card item={item()} category="unstarted" members={members} href="?item=BIL-7" now={0} statuses={statuses} onMoveTo={() => {}} locked={false} meta={meta} />
            </ul>
          </SortableContext>
        </DndContext>,
      ),
    );
  render(full);
  const chip = host.querySelector<HTMLElement>('[data-meta="blocked"]')!;
  expect(chip.textContent).toBe("Diblokir");
  // An outline chip in the danger colour, never the high-priority fill.
  expect(chip.className).toContain("border-danger");
  expect(chip.className).toContain("text-danger");
  expect(chip.className).not.toContain("chip-high");
  expect(chip.querySelector("svg.lucide-ban")).not.toBeNull();
  // The card's link names it (screen readers hear "Diblokir").
  expect(host.querySelector("a")!.textContent).toContain("Diblokir");

  // The page computes `blocked` from the relations (isBlocked): not blocked, no chip.
  render({ ...full, blocked: false });
  expect(host.querySelector('[data-meta="blocked"]')).toBeNull();
  render(undefined);
  expect(host.querySelector('[data-meta="blocked"]')).toBeNull();
});

test("a card with several requesters shows the first and how many more", () => {
  const e = (name: string) => ({ name, email: `${name.toLowerCase()}@contoh.id`, confirmed: false, last_email: null });
  const many = item({ requester: { name: "Sari", email: "sari@contoh.id", confirmation: null, last_email: null }, requesters: [e("Sari"), e("Budi"), e("Ani")] });
  act(() => root.render(<CardPreview item={many} category="unstarted" members={members} now={0} />));
  expect(host.textContent).toContain("✉️ Sari +2");
  act(() => root.render(<CardPreview item={{ ...many, requesters: [e("Sari")] }} category="unstarted" members={members} now={0} />));
  expect(host.textContent).toContain("✉️ Sari");
  expect(host.textContent).not.toContain("+");
});
