import { beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Comment, Project } from "@/lib/types";
import { COMMENT_TIMEOUT_MS, commentsOf, deleteComment, docText, editComment, isTempComment, sendComment } from "./comments";

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const project: Project = { id: "p1", key: "BIL", name: "B", emoji: "x", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const comment = (id: string, over: Partial<Comment> = {}): Comment => ({
  id, item_id: "i1", kind: "member", author_user_id: "u-me", requester_name: null, body: doc(id), body_text: id, to_requester: false,
  version: 1, created_at: "2026-12-10T10:00:00Z", edited_at: null, ...over,
});

function setup() {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: [], seq: 1 });
  return sync;
}
const ids = (s: ProjectSync) => commentsOf(s.getState().comments, "i1").map((c) => c.id);

beforeEach(() => {
  mocks.apiFetch.mockReset();
});

describe("commentsOf / docText", () => {
  test("one item's comments, oldest first, ties by id", () => {
    const m = new Map<string, Comment>();
    for (const c of [
      comment("c3", { created_at: "2026-12-10T12:00:00Z" }),
      comment("c2", { created_at: "2026-12-10T10:00:00Z" }),
      comment("c1", { created_at: "2026-12-10T10:00:00Z" }),
      comment("x", { item_id: "other" }),
    ])
      m.set(c.id, c);
    expect(commentsOf(m, "i1").map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
  });
  test("comments order by instant across zones ('Z' from the browser, '+07:00' from a WIB api)", () => {
    const m = new Map<string, Comment>();
    for (const c of [
      comment("late", { created_at: "2026-12-10T05:00:00.000Z" }), // 12:00 WIB
      comment("early", { created_at: "2026-12-10T11:00:00.123456+07:00" }), // 04:00 UTC
    ])
      m.set(c.id, c);
    expect(commentsOf(m, "i1").map((c) => c.id)).toEqual(["early", "late"]);
  });
  test("plain text of a document, mentions as @label", () => {
    expect(
      docText({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hai " }, { type: "mention", attrs: { id: "u", label: "budi" } }] }, { type: "paragraph" }] }).trim(),
    ).toBe("Hai @budi");
    expect(docText({ type: "doc", content: [{ type: "paragraph" }] }).trim()).toBe("");
  });
});

describe("sendComment", () => {
  test("shows a temp comment at once, posts with one mutation id, and swaps in the response", async () => {
    const sync = setup();
    let finish!: (c: Comment) => void;
    mocks.apiFetch.mockReturnValue(new Promise<Comment>((r) => (finish = r)));

    const done = sendComment(sync, { itemId: "i1", userId: "u-me", body: doc("halo"), toRequester: true });
    expect(ids(sync)).toHaveLength(1);
    const temp = commentsOf(sync.getState().comments, "i1")[0];
    expect(isTempComment(temp)).toBe(true);
    expect(temp).toMatchObject({ body_text: "halo", to_requester: true, author_user_id: "u-me", kind: "member" });
    const [path, init] = mocks.apiFetch.mock.calls[0];
    expect(path).toBe("/api/items/i1/comments");
    expect(init).toMatchObject({ method: "POST", timeoutMs: COMMENT_TIMEOUT_MS, json: { body: doc("halo"), to_requester: true } });
    expect(init.mutationId).toMatch(/\S/);

    finish(comment("real", { body_text: "halo", to_requester: true }));
    expect(await done).toEqual({ ok: true });
    expect(ids(sync)).toEqual(["real"]);
    expect(sync.pendingCount).toBe(0);
  });

  test("rolls back the temp comment and returns the server's message on an error", async () => {
    const sync = setup();
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "requester_required", "Task ini perlu email pemohon. Isi email pemohon dulu."));
    const res = await sendComment(sync, { itemId: "i1", userId: "u-me", body: doc("halo"), toRequester: true });
    expect(res).toEqual({ ok: false, message: "Task ini perlu email pemohon. Isi email pemohon dulu." });
    expect(ids(sync)).toEqual([]);
    expect(sync.pendingCount).toBe(0);
  });

  test("a timeout says it is not certain, and rolls back", async () => {
    const sync = setup();
    mocks.apiFetch.mockRejectedValue(new ApiError(0, "timeout", "Server tidak merespons"));
    expect(await sendComment(sync, { itemId: "i1", userId: "u-me", body: doc("halo"), toRequester: false })).toEqual({
      ok: false,
      message: "Belum pasti terkirim. Periksa daftar komentar sebelum mengirim ulang.",
    });
    expect(ids(sync)).toEqual([]);
  });

  test("a network error is a generic failure and rolls back", async () => {
    const sync = setup();
    mocks.apiFetch.mockRejectedValue(new ApiError(0, "network", "Tidak dapat terhubung ke server"));
    expect(await sendComment(sync, { itemId: "i1", userId: "u-me", body: doc("halo"), toRequester: false })).toEqual({ ok: false, message: "Gagal mengirim komentar" });
    expect(ids(sync)).toEqual([]);
  });

  test("an empty comment and a resyncing board never reach the server", async () => {
    const sync = setup();
    expect(await sendComment(sync, { itemId: "i1", userId: "u-me", body: { type: "doc", content: [{ type: "paragraph" }] }, toRequester: false })).toEqual({
      ok: false,
      message: "Komentar tidak boleh kosong",
    });
    sync.beginResync();
    expect(await sendComment(sync, { itemId: "i1", userId: "u-me", body: doc("halo"), toRequester: false })).toEqual({
      ok: false,
      message: "Papan sedang disinkronkan, coba lagi",
    });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(ids(sync)).toEqual([]);
  });
});

describe("editComment / deleteComment", () => {
  test("edit puts the response in the state", async () => {
    const sync = setup();
    sync.seedItemDetail("i1", { comments: [comment("c1")] });
    mocks.apiFetch.mockResolvedValue(comment("c1", { body_text: "baru", version: 2, edited_at: "2026-12-10T11:00:00Z" }));
    expect(await editComment(sync, "c1", doc("baru"))).toEqual({ ok: true });
    expect(mocks.apiFetch.mock.calls[0][0]).toBe("/api/comments/c1");
    expect(mocks.apiFetch.mock.calls[0][1]).toMatchObject({ method: "PATCH", json: { body: doc("baru") } });
    expect(sync.getState().comments.get("c1")).toMatchObject({ body_text: "baru", version: 2 });
  });

  test("edit failure keeps the old comment and reports the 403", async () => {
    const sync = setup();
    sync.seedItemDetail("i1", { comments: [comment("c1")] });
    mocks.apiFetch.mockRejectedValue(new ApiError(403, "forbidden", "Hanya penulis yang dapat mengubah komentar"));
    expect(await editComment(sync, "c1", doc("baru"))).toEqual({ ok: false, message: "Hanya penulis yang dapat mengubah komentar" });
    expect(sync.getState().comments.get("c1")?.body_text).toBe("c1");
  });

  test("delete hides the comment at once; a failure brings it back", async () => {
    const sync = setup();
    sync.seedItemDetail("i1", { comments: [comment("c1")] });
    let fail!: (e: unknown) => void;
    mocks.apiFetch.mockReturnValue(new Promise((_, rej) => (fail = rej)));
    const done = deleteComment(sync, "c1");
    expect(ids(sync)).toEqual([]);
    fail(new ApiError(403, "forbidden", "Hanya penulis"));
    expect(await done).toEqual({ ok: false, message: "Hanya penulis" });
    expect(ids(sync)).toEqual(["c1"]);
  });

  test("delete that succeeds stays hidden", async () => {
    const sync = setup();
    sync.seedItemDetail("i1", { comments: [comment("c1")] });
    mocks.apiFetch.mockResolvedValue(undefined);
    expect(await deleteComment(sync, "c1")).toEqual({ ok: true });
    expect(mocks.apiFetch.mock.calls[0][1]).toMatchObject({ method: "DELETE" });
    expect(ids(sync)).toEqual([]);
  });
});
