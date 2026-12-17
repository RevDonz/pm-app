import { describe, expect, test, vi } from "vitest";
import type { Item, Status, StatusCategory } from "@/lib/types";
import { dialogDropInterceptor, type WorkflowDialogRequest } from "./dropInterceptor";

const mk = (category: StatusCategory): Status => ({ id: `s-${category}`, name: category, category, position: 0, color: "" });
const item = (over: Partial<Item> = {}): Item => ({
  id: "i1", project_id: "p1", number: 1, key: "BIL-1", type: "task", title: "T", has_description: false, description_rev: 0, status_id: "s-started",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null,
  version: 1, created_at: "", updated_at: "", ...over,
});
const withEmail = { name: "Sari", email: "sari@contoh.id", confirmation: null, last_email: null };

function run(from: StatusCategory, to: StatusCategory, requester: boolean, answer: unknown = { ok: 1 }) {
  const open = vi.fn<(r: WorkflowDialogRequest) => Promise<never>>().mockResolvedValue(answer as never);
  const it = item({ requester: requester ? withEmail : null });
  const result = dialogDropInterceptor(open, () => from)(it, mk(to));
  return { open, result };
}

describe("dialogDropInterceptor", () => {
  test.each<[StatusCategory, StatusCategory, boolean, WorkflowDialogRequest["kind"] | null]>([
    // to awaiting_confirmation: always the awaiting dialog (it collects a missing email), unless already there
    ["started", "awaiting_confirmation", false, "awaiting"],
    ["review", "awaiting_confirmation", true, "awaiting"],
    ["awaiting_confirmation", "awaiting_confirmation", true, null],
    // to done
    ["started", "done", true, "awaiting"],
    ["review", "done", false, null],
    ["awaiting_confirmation", "done", true, "close_without_confirmation"],
    ["awaiting_confirmation", "done", false, null],
    // to cancelled
    ["started", "cancelled", true, "cancel"],
    ["awaiting_confirmation", "cancelled", true, "cancel"],
    ["started", "cancelled", false, null],
    // everything else
    ["done", "started", true, null],
    ["unstarted", "review", true, null],
    ["started", "backlog", true, null],
  ])("%s -> %s, requester email: %s", async (from, to, requester, kind) => {
    const { open, result } = run(from, to, requester);
    if (kind === null) {
      expect(await result).toEqual({});
      expect(open).not.toHaveBeenCalled();
    } else {
      expect(await result).toEqual({ ok: 1 });
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.mock.calls[0][0]).toMatchObject({ kind, item: { id: "i1" }, status: { category: to } });
    }
  });

  test.each<StatusCategory>(["done", "cancelled", "awaiting_confirmation"])("reordering inside %s with a requester email never opens a dialog", async (cat) => {
    const open = vi.fn();
    const it = item({ status_id: `s-${cat}`, requester: withEmail });
    expect(await dialogDropInterceptor(open, () => cat)(it, mk(cat))).toEqual({});
    expect(open).not.toHaveBeenCalled();
  });

  test("a dialog that is cancelled (null) cancels the move", async () => {
    expect(await run("started", "done", true, null).result).toBeNull();
    expect(await run("awaiting_confirmation", "done", true, null).result).toBeNull();
    expect(await run("started", "cancelled", true, null).result).toBeNull();
  });

  test("a requester with a blank email counts as none", async () => {
    const open = vi.fn();
    const it = item({ requester: { ...withEmail, email: "" } });
    expect(await dialogDropInterceptor(open, () => "started")(it, mk("cancelled"))).toEqual({});
    expect(open).not.toHaveBeenCalled();
  });
});
