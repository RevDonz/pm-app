import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Cycle, Item, Status } from "@/lib/types";
import { AcceptDialog } from "./AcceptDialog";
import { DeclineDialog } from "./DeclineDialog";
import { DuplicateDialog } from "./DuplicateDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const base: Item = {
  id: "i1", project_id: "p1", number: 150, key: "BIL-150", type: "task", title: "Minta laporan", has_description: false, description_rev: 0,
  status_id: "s-back", priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
  requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", intake_state: "pending",
};
const withRequester: Item = { ...base, requester: { name: "Sari", email: "sari@contoh.id", confirmation: null, last_email: null } };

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

const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);
const field = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim() === label);
  return document.getElementById(l?.getAttribute("for") ?? "") as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
};
function type(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error("no such field");
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function choose(el: HTMLSelectElement | null, value: string) {
  if (!el) throw new Error("no such select");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const click = (b: HTMLElement | null | undefined) => act(() => b!.click());
const text = () => document.body.textContent ?? "";
const NOTIFY = "Beri tahu pemohon lewat email bahwa permintaannya dibatalkan.";
const REASON = "Alasan (opsional, dicatat sebagai komentar internal)";

describe("DeclineDialog", () => {
  function mount(item: Item, declinedBefore: boolean | null = false, result: string | null = null) {
    const onDecline = vi.fn(async () => result);
    const onClose = vi.fn();
    act(() => root.render(<DeclineDialog item={item} declinedBefore={declinedBefore} onDecline={onDecline} onClose={onClose} />));
    return { onDecline, onClose };
  }

  test("the decline email checkbox shows only with a requester email and starts checked", async () => {
    mount(base);
    expect(text()).toContain("Tolak permintaan?");
    expect(field(REASON)).not.toBeNull();
    expect(field(NOTIFY)).toBeNull();

    act(() => root.render(<DeclineDialog item={withRequester} declinedBefore={false} onDecline={vi.fn()} onClose={vi.fn()} />));
    const box = field(NOTIFY) as HTMLInputElement;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(true);
    expect(button("Batal")).toBeDefined();
    expect(button("Tolak")).toBeDefined();
  });

  test("Tolak sends the reason and the email choice; without an email no choice is sent", async () => {
    const { onDecline, onClose } = mount(withRequester);
    type(field(REASON) as HTMLTextAreaElement, "Sudah dikerjakan di BIL-9");
    click(field(NOTIFY));
    await act(async () => click(button("Tolak")));
    expect(onDecline).toHaveBeenCalledWith({ reason: "Sudah dikerjakan di BIL-9", notify_requester: false });
    expect(onClose).not.toHaveBeenCalled(); // the caller closes on success

    act(() => root.unmount());
    root = createRoot(host);
    const second = mount(base);
    await act(async () => click(button("Tolak")));
    expect(second.onDecline).toHaveBeenCalledWith({ reason: "" });
  });

  test("a refusal stays in the dialog", async () => {
    mount(withRequester, false, "Proyek ini diarsipkan. Admin bisa memulihkannya.");
    await act(async () => click(button("Tolak")));
    expect(document.querySelector("[role='alert']")?.textContent).toBe("Proyek ini diarsipkan. Admin bisa memulihkannya.");
  });

  test("declined before: a warning that the requester gets a second email, only while the email goes out", () => {
    mount(withRequester, true);
    const warning = "Permintaan ini pernah ditolak sebelumnya, jadi pemohon mungkin sudah menerima email pembatalan. Bila tetap dicentang, pemohon akan menerima email lagi.";
    expect(text()).toContain(warning);
    click(field(NOTIFY));
    expect(text()).not.toContain(warning);
    act(() => root.render(<DeclineDialog item={base} declinedBefore onDecline={vi.fn()} onClose={vi.fn()} />));
    expect(text()).not.toContain(warning); // no email, no second email
  });

  // --- T31 fix round 1
  test("unknown (the check failed): the warning shows to be safe; while checking, Tolak waits", async () => {
    mount(withRequester, null);
    expect(document.querySelector("[data-second-email]")).not.toBeNull();
    const onDecline = vi.fn(async () => null);
    act(() => root.render(<DeclineDialog item={withRequester} declinedBefore={null} checking onDecline={onDecline} onClose={vi.fn()} />));
    expect(button("Tolak")?.disabled).toBe(true);
    await act(async () => click(button("Tolak")));
    expect(onDecline).not.toHaveBeenCalled();
    // No email goes out: nothing to wait for.
    click(field(NOTIFY));
    expect(button("Tolak")?.disabled).toBe(false);
    act(() => root.render(<DeclineDialog item={withRequester} declinedBefore={false} onDecline={onDecline} onClose={vi.fn()} />));
    click(field(NOTIFY));
    expect(document.querySelector("[data-second-email]")).toBeNull();
  });

  test("the reason is capped at 1000 characters (the api's limit)", () => {
    mount(base);
    expect((field(REASON) as HTMLTextAreaElement).maxLength).toBe(1000);
  });
});

describe("AcceptDialog", () => {
  const statuses: Status[] = [
    { id: "s-back", name: "Backlog", category: "backlog", position: 0, color: "" },
    { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "" },
    { id: "s-done", name: "Done", category: "done", position: 2, color: "" },
  ];
  const cycles: Cycle[] = [{ id: "c1", project_id: "p1", name: "Sprint 12", goal: null, start_date: "2026-12-07", end_date: "2999-12-20", version: 1, created_at: "" }];

  test("Terima {KEY} ke papan: open statuses, the first unstarted by default, Tugaskan ke saya, an optional cycle", async () => {
    const onAccept = vi.fn(async () => null);
    act(() => root.render(<AcceptDialog item={base} statuses={statuses} cycles={cycles} onAccept={onAccept} onClose={vi.fn()} />));
    expect(text()).toContain("Terima BIL-150 ke papan");
    const status = field("Status") as HTMLSelectElement;
    expect([...status.options].map((o) => o.value)).toEqual(["s-back", "s-todo"]);
    expect(status.value).toBe("s-todo");
    const cycle = field("Siklus") as HTMLSelectElement;
    expect([...cycle.options].map((o) => o.textContent)).toEqual(["Tanpa siklus", "Sprint 12"]);
    await act(async () => click(button("Terima")));
    expect(onAccept).toHaveBeenLastCalledWith({ status_id: "s-todo", assign_to_me: false, cycle_id: null });

    choose(status, "s-back");
    click(field("Tugaskan ke saya"));
    choose(cycle, "c1");
    await act(async () => click(button("Terima")));
    expect(onAccept).toHaveBeenLastCalledWith({ status_id: "s-back", assign_to_me: true, cycle_id: "c1" });
  });

  test("no cycle to join: no Siklus field", () => {
    act(() => root.render(<AcceptDialog item={base} statuses={statuses} cycles={[]} onAccept={vi.fn()} onClose={vi.fn()} />));
    expect(field("Siklus")).toBeNull();
  });
});

describe("DuplicateDialog", () => {
  const target: Item = { ...base, id: "t9", number: 9, key: "BIL-9", title: "Laporan bulanan", intake_state: null, status_id: "s-todo" };

  test("Duplikat dari…: pick a task, then Tandai duplikat; the email choice with a requester", async () => {
    const onDuplicate = vi.fn(async () => null);
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <DuplicateDialog item={withRequester} project={{ id: "p1", key: "BIL" }} items={[target]} declinedBefore={false} onDuplicate={onDuplicate} onClose={vi.fn()} />
        </QueryClientProvider>,
      ),
    );
    expect(button("Tandai duplikat")?.disabled).toBe(true);
    act(() => document.querySelector<HTMLElement>("[data-task-option='BIL-9']")!.click());
    expect(text()).toContain("BIL-9");
    expect((field(NOTIFY) as HTMLInputElement).checked).toBe(true);
    await act(async () => click(button("Tandai duplikat")));
    expect(onDuplicate).toHaveBeenCalledWith({ item_id: "t9", notify_requester: true }, target);
  });
});
