// The Intake page's pure helpers and actions (spec §5.5). Dates must not depend
// on the machine's zone: the file runs under America/New_York (set before the
// modules are loaded, like wib.test.ts), so `make test-web` catches a regression.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

process.env.TZ = "America/New_York";

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("./api", async (orig) => ({ ...(await orig<typeof import("./api")>()), apiFetch: mocks.apiFetch }));

const intake = await import("./intake");
const { ProjectSync } = await import("./sync/ProjectSync");
const { ApiError } = await import("./api");
const { QueryClient } = await import("@tanstack/react-query");
const { lookupQueryKey } = await import("./search");
import type { Activity, Cycle, Item, Project, Status } from "./types";

const {
  acceptCycles,
  acceptIntake,
  acceptStatuses,
  declineIntake,
  declinedBefore,
  defaultAcceptStatus,
  duplicateIntake,
  fetchDeclinedPage,
  intakeChip,
  intakeRows,
  intakeTabFrom,
  reopenIntake,
  snoozeBounds,
  snoozeIntake,
  snoozePresets,
} = intake;

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const STATUSES: Status[] = [
  { id: "s-back", name: "Backlog", category: "backlog", position: 0, color: "" },
  { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "" },
  { id: "s-todo2", name: "Siap", category: "unstarted", position: 2, color: "" },
  { id: "s-doing", name: "Dikerjakan", category: "started", position: 3, color: "" },
  { id: "s-rev", name: "Review", category: "review", position: 4, color: "" },
  { id: "s-wait", name: "Menunggu Konfirmasi", category: "awaiting_confirmation", position: 5, color: "" },
  { id: "s-done", name: "Done", category: "done", position: 6, color: "" },
  { id: "s-cancel", name: "Dibatalkan", category: "cancelled", position: 7, color: "" },
];

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1", project_id: "p1", number: 150, key: "BIL-150", type: "task", title: "Minta laporan", status_id: "s-back", priority: "none",
    sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me", requester: null, requesters: [], bug: null, version: 3,
    has_description: false, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", intake_state: "pending", ...over,
  };
}

function syncWith(...intakeItems: Item[]) {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: STATUSES, labels: [], members: [], items: [], intake: intakeItems, seq: 1 });
  return sync;
}

beforeEach(() => mocks.apiFetch.mockReset());
afterEach(() => vi.useRealTimers());

describe("dates", () => {
  test("the process zone really is America/New_York", () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("America/New_York");
  });

  test("snooze presets use the WIB date even when the browser runs in another time zone", () => {
    // 15 Des 01:00 WIB (a Tuesday); 14 Dec 13:00 in New York.
    const now = Date.parse("2026-12-14T18:00:00Z");
    expect(snoozePresets(now)).toEqual([
      { label: "Besok", until: "2026-12-16" },
      { label: "Senin depan", until: "2026-12-21" },
      { label: "1 bulan lagi", until: "2027-01-15" },
    ]);
  });

  test("Senin depan is the next Monday after today; a month later keeps to the month's last day", () => {
    // Sunday 20 Des WIB → Monday 21 Des; Monday 21 Des → Monday 28 Des.
    expect(snoozePresets(Date.parse("2026-12-20T05:00:00Z"))[1].until).toBe("2026-12-21");
    expect(snoozePresets(Date.parse("2026-12-21T05:00:00Z"))[1].until).toBe("2026-12-28");
    // 31 Jan → 28 Feb (2027 is not a leap year); 31 Mar → 30 Apr.
    expect(snoozePresets(Date.parse("2027-01-31T05:00:00Z"))[2].until).toBe("2027-02-28");
    expect(snoozePresets(Date.parse("2027-03-31T05:00:00Z"))[2].until).toBe("2027-04-30");
  });

  test("snoozeBounds: tomorrow to a year from today, in WIB (the api's 365 days)", () => {
    expect(snoozeBounds(Date.parse("2026-12-14T18:00:00Z"))).toEqual({ min: "2026-12-16", max: "2027-12-15" });
  });

  test("intakeChip: pending, snoozed until 2026-12-22 → 'Ditunda sampai Sel, 22 Des', declined", () => {
    expect(intakeChip(item({ intake_state: "pending" }))).toBe("Menunggu disaring");
    expect(intakeChip(item({ intake_state: "snoozed", intake_snoozed_until: "2026-12-22" }))).toBe("Ditunda sampai Sel, 22 Des");
    expect(intakeChip(item({ intake_state: "declined" }))).toBe("Ditolak");
    // A snoozed request without its date (never sent by the api): still says it is snoozed.
    expect(intakeChip(item({ intake_state: "snoozed" }))).toBe("Ditunda");
  });
});

describe("lists and dialog options", () => {
  test("intakeTabFrom: pending by default; only the three tab names are read", () => {
    expect(intakeTabFrom(null)).toBe("pending");
    expect(intakeTabFrom("snoozed")).toBe("snoozed");
    expect(intakeTabFrom("declined")).toBe("declined");
    expect(intakeTabFrom("accepted")).toBe("pending");
  });

  test("intakeRows: one state; pending newest first, snoozed soonest first", () => {
    const a = item({ id: "a", created_at: "2026-12-10T01:00:00Z" });
    // An old "+07:00" row: compared as an instant (2026-12-10T02:00Z), not as a string.
    const b = item({ id: "b", created_at: "2026-12-10T09:00:00+07:00" });
    const s1 = item({ id: "s1", intake_state: "snoozed", intake_snoozed_until: "2026-12-30" });
    const s2 = item({ id: "s2", intake_state: "snoozed", intake_snoozed_until: "2026-12-20" });
    const map = new Map([a, b, s1, s2].map((x) => [x.id, x]));
    expect(intakeRows(map, "pending").map((x) => x.id)).toEqual(["b", "a"]);
    expect(intakeRows(map, "snoozed").map((x) => x.id)).toEqual(["s2", "s1"]);
  });

  test("Terima: open statuses only, the first unstarted by default; cycles that have not ended", () => {
    expect(acceptStatuses(STATUSES).map((s) => s.id)).toEqual(["s-back", "s-todo", "s-todo2", "s-doing", "s-rev"]);
    expect(defaultAcceptStatus(STATUSES)).toBe("s-todo");
    expect(defaultAcceptStatus(STATUSES.filter((s) => s.category !== "unstarted"))).toBe("s-back");
    const cycle = (id: string, start: string, end: string): Cycle =>
      ({ id, project_id: "p1", name: id, goal: null, start_date: start, end_date: end, version: 1, created_at: "" });
    const cycles = [cycle("later", "2026-12-21", "2027-01-03"), cycle("ended", "2026-11-30", "2026-12-13"), cycle("now", "2026-12-07", "2026-12-20")];
    // F31: an ended cycle (end_date < today WIB) takes no new items; today's last day still does.
    expect(acceptCycles(cycles, "2026-12-14").map((c) => c.id)).toEqual(["now", "later"]);
    expect(acceptCycles(cycles, "2026-12-21").map((c) => c.id)).toEqual(["later"]);
  });

  test("declinedBefore: an intake_declined row in the activity (the requester was already told once)", () => {
    const row = (kind: string): Activity => ({ id: kind, item_id: "i1", actor_user_id: "u", actor_label: "Ani", kind, data: null, created_at: "2026-12-10T00:00:00Z" });
    expect(declinedBefore(undefined)).toBe(false);
    expect(declinedBefore([row("created"), row("intake_snoozed")])).toBe(false);
    expect(declinedBefore([row("created"), row("intake_declined"), row("intake_reopened")])).toBe(true);
  });
});

describe("actions", () => {
  test("Terima: the request leaves the list at once and comes back on the board with the item.created echo", async () => {
    const sync = syncWith(item());
    let resolve!: (v: unknown) => void;
    mocks.apiFetch.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const done = acceptIntake(sync, "i1", { status_id: "s-todo", assign_to_me: true, cycle_id: "c1" });
    expect(sync.getState().intake.has("i1")).toBe(false);
    const [url, opts] = mocks.apiFetch.mock.calls[0];
    expect(url).toBe("/api/items/i1/intake/accept");
    expect(opts).toMatchObject({ method: "POST", json: { status_id: "s-todo", assign_to_me: true, cycle_id: "c1" } });
    resolve({ id: "i1", version: 4 });
    expect(await done).toEqual({ ok: true });
    // No tombstone at version 4: the echo (same version) must still put the task on the board.
    sync.onEvent({ seq: 2, type: "item.created", entity_id: "i1", version: 4, actor_user_id: "u-me", client_mutation_id: opts.mutationId, payload: item({ version: 4, status_id: "s-todo", intake_state: "accepted" }) });
    expect(sync.getState().items.get("i1")?.status_id).toBe("s-todo");
    expect(sync.getState().intake.has("i1")).toBe(false);
  });

  test("Terima without a cycle sends none; a refusal puts the request back with the api's message", async () => {
    const sync = syncWith(item());
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(422, "invalid_cycle", "Siklus sudah berakhir."));
    const res = await acceptIntake(sync, "i1", { status_id: "s-todo", assign_to_me: false, cycle_id: null });
    expect(mocks.apiFetch.mock.calls[0][1].json).toEqual({ status_id: "s-todo", assign_to_me: false });
    expect(res).toEqual({ ok: false, message: "Siklus sudah berakhir." });
    expect(sync.getState().intake.has("i1")).toBe(true);
  });

  test("Tolak: removed at once, confirmed with {removed}; the reason and the email choice are sent", async () => {
    const sync = syncWith(item());
    mocks.apiFetch.mockResolvedValueOnce({ id: "i1", version: 4 });
    expect(await declineIntake(sync, "i1", { reason: "  Sudah ada  ", notify_requester: false })).toEqual({ ok: true });
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/items/i1/intake/decline");
    expect(mocks.apiFetch.mock.calls[0][1].json).toEqual({ reason: "Sudah ada", notify_requester: false });
    expect(sync.getState().intake.has("i1")).toBe(false);
    // An older copy (the echo of an edit made before) cannot bring it back.
    sync.onEvent({ seq: 2, type: "intake.updated", entity_id: "i1", version: 4, actor_user_id: "u", client_mutation_id: null, payload: item({ version: 4 }) });
    expect(sync.getState().intake.has("i1")).toBe(false);
  });

  test("Tolak with an empty reason sends none; a network failure puts it back", async () => {
    const sync = syncWith(item());
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(0, "network", "offline"));
    const res = await declineIntake(sync, "i1", { reason: "   " });
    expect(mocks.apiFetch.mock.calls[0][1].json).toEqual({});
    expect(res).toEqual({ ok: false, message: "Gagal menolak permintaan" });
    expect(sync.getState().intake.has("i1")).toBe(true);
  });

  test("Tandai duplikat: POST item_id, removed at once", async () => {
    const sync = syncWith(item());
    mocks.apiFetch.mockResolvedValueOnce({ id: "i1", version: 4 });
    expect(await duplicateIntake(sync, "i1", { item_id: "t9", notify_requester: true })).toEqual({ ok: true });
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/items/i1/intake/duplicate");
    expect(mocks.apiFetch.mock.calls[0][1].json).toEqual({ item_id: "t9", notify_requester: true });
    expect(sync.getState().intake.has("i1")).toBe(false);
  });

  test("Tunda: the row moves to Ditunda at once with its date", async () => {
    const sync = syncWith(item());
    mocks.apiFetch.mockResolvedValueOnce({ id: "i1", version: 4 });
    const done = snoozeIntake(sync, "i1", "2026-12-21");
    expect(sync.getState().intake.get("i1")).toMatchObject({ intake_state: "snoozed", intake_snoozed_until: "2026-12-21" });
    expect(await done).toEqual({ ok: true });
    expect(mocks.apiFetch.mock.calls[0][1].json).toEqual({ until: "2026-12-21" });
  });

  test("Buka lagi: POST reopen (the intake.updated echo brings it back to Menunggu)", async () => {
    mocks.apiFetch.mockResolvedValueOnce({ id: "i1", version: 5 });
    expect(await reopenIntake(syncWith(), "i1")).toEqual({ ok: true });
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/items/i1/intake/reopen");
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "project_archived", "Proyek ini diarsipkan. Admin bisa memulihkannya."));
    expect(await reopenIntake(syncWith(), "i1")).toEqual({ ok: false, message: "Proyek ini diarsipkan. Admin bisa memulihkannya." });
  });

  test("while the board resyncs, no action is sent", async () => {
    const sync = syncWith(item());
    sync.beginResync();
    expect(await acceptIntake(sync, "i1", { status_id: "s-todo", assign_to_me: false, cycle_id: null })).toMatchObject({ ok: false });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  test("fetchDeclinedPage: state=declined and the cursor", async () => {
    mocks.apiFetch.mockResolvedValue({ items: [], next_cursor: null });
    await fetchDeclinedPage("p1", null);
    await fetchDeclinedPage("p1", "2026-12-10T00:00:00Z,abc");
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/projects/p1/intake?state=declined");
    expect(mocks.apiFetch.mock.calls[1][0]).toBe("/api/projects/p1/intake?state=declined&cursor=2026-12-10T00%3A00%3A00Z%2Cabc");
  });
});

// --- Fix round 1 (T31 review)
describe("page logic", () => {
  const { nextKeyAfter, declinedRefreshNeeded, afterReopen, declinedQueryKey: dq } = intake;
  const ev = (type: string, payload: unknown, actor = "u-other") => ({ seq: 9, type, entity_id: (payload as { id?: string })?.id ?? null, version: 4, client_mutation_id: null, actor_user_id: actor, payload });

  test("nextKeyAfter: the next row, else the previous one, else none", () => {
    const rows = [item({ id: "a", key: "T-1" }), item({ id: "b", key: "T-2" }), item({ id: "c", key: "T-3" })];
    expect(nextKeyAfter(rows, "a")).toBe("T-2");
    expect(nextKeyAfter(rows, "c")).toBe("T-2");
    expect(nextKeyAfter([rows[0]], "a")).toBeNull();
    expect(nextKeyAfter(rows, "zz")).toBeNull();
  });

  test("F14: a REMOTE decline, a reopen of a held row, a snapshot or a resync refresh Ditolak; other edits do not", () => {
    const held = (id: string) => id === "d1";
    expect(declinedRefreshNeeded(ev("intake.updated", item({ id: "x", intake_state: "declined" })), held)).toBe(true);
    expect(declinedRefreshNeeded(ev("intake.updated", item({ id: "d1", intake_state: "pending" })), held)).toBe(true);
    expect(declinedRefreshNeeded(ev("intake.deleted", { id: "d1" }), held)).toBe(true);
    expect(declinedRefreshNeeded(null, held)).toBe(true);
    expect(declinedRefreshNeeded(ev("project.resync", {}), held)).toBe(true);
    expect(declinedRefreshNeeded(ev("intake.updated", item({ id: "x", intake_state: "pending" })), held)).toBe(false);
    expect(declinedRefreshNeeded(ev("item.updated", item({ id: "d1" })), held)).toBe(false);
  });

  test("afterReopen: off the Ditolak cache, and the panel's lookup copy reads pending (no second Buka lagi)", () => {
    const qc = new QueryClient();
    const d1 = item({ id: "d1", key: "BIL-7", intake_state: "declined" });
    const d2 = item({ id: "d2", key: "BIL-8", intake_state: "declined" });
    qc.setQueryData(dq("p1"), { pages: [{ items: [d1, d2], next_cursor: null }], pageParams: [null] });
    qc.setQueryData(lookupQueryKey("BIL-7"), { item: { ...d1, description: null }, project: { id: "p1", key: "BIL", name: "Billing" } });
    afterReopen(qc, "p1", d1);
    const pages = qc.getQueryData<{ pages: { items: Item[] }[] }>(dq("p1"))!.pages;
    expect(pages[0].items.map((x) => x.id)).toEqual(["d2"]);
    expect(qc.getQueryData<{ item: Item }>(lookupQueryKey("bil-7"))!.item.intake_state).toBe("pending");
  });

  test("Buka lagi waits while the board resyncs", async () => {
    const sync = syncWith();
    sync.beginResync();
    expect(await reopenIntake(sync, "d1")).toMatchObject({ ok: false });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });
});
