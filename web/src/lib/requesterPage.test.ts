import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { checkComment, deriveView, errorText, formatDeadline, MSG_NETWORK, MSG_YOU_CONFIRMED, progressLine, statusLabel, type PublicView } from "./requesterPage";

const base: PublicView = {
  app_name: "Flow", key: "BIL-1", title: "Cetak ulang", status_category: "awaiting_confirmation",
  note: null, confirmation: { id: "c1", status: "pending", expires_at: "2026-12-18T03:00:00Z" }, thread: [], can_reply: true,
};
const conf = (id: string, status: string) => ({ id, status, expires_at: "2026-12-18T03:00:00Z" });
const with_ = (p: Partial<PublicView>): PublicView => ({ ...base, ...p });

describe("several requesters", () => {
  const pending = (over: object) => with_({ confirmation: { id: "c1", status: "pending", expires_at: "2026-12-18T03:00:00Z", confirmed: 1, total: 3, you_confirmed: false, ...over } });

  it("not yet confirmed: the choice stays, with the progress line", () => {
    const r = pending({});
    expect(deriveView(r, null)).toMatchObject({ showConfirmation: true, waitingOthers: false });
    expect(progressLine(r.confirmation)).toBe("1 dari 3 pemohon sudah mengonfirmasi");
  });
  it("you confirmed: no buttons, waiting for the others, the reply box open", () => {
    const r = pending({ you_confirmed: true, confirmed: 2 });
    expect(deriveView(r, null)).toMatchObject({ showConfirmation: false, waitingOthers: true, showReply: true, banner: null });
    expect(MSG_YOU_CONFIRMED).toBe("Anda sudah mengonfirmasi. Menunggu pemohon lain.");
    expect(progressLine(r.confirmation)).toBe("2 dari 3 pemohon sudah mengonfirmasi");
  });
  it("right after your confirm, a still pending round is 'recorded', not 'sudah dijawab'", () => {
    const r = pending({ you_confirmed: true, confirmed: 2 });
    expect(deriveView(r, { kind: "confirm", confirmationId: "c1" }).banner).toBe("recorded");
  });
  it("the last confirm ends the round as before", () => {
    const r = with_({ status_category: "done", can_reply: false, confirmation: { id: "c1", status: "confirmed", expires_at: "2026-12-18T03:00:00Z", confirmed: 3, total: 3, you_confirmed: true } });
    expect(deriveView(r, { kind: "confirm", confirmationId: "c1" }).banner).toBe("thanks");
    expect(deriveView(r, null).waitingOthers).toBe(false);
    expect(progressLine(r.confirmation)).toBeNull();
  });
  it("no progress for one requester or without counts", () => {
    expect(progressLine(pending({ total: 1, confirmed: 0 }).confirmation)).toBeNull();
    expect(progressLine(base.confirmation)).toBeNull();
  });
});

describe("deriveView", () => {
  it("pending confirmation shows the choice and no reply box", () => {
    expect(deriveView(base, null)).toEqual({ banner: null, showConfirmation: true, waitingOthers: false, showReply: false, keptText: null });
  });
  it("in progress without a pending confirmation shows the reply box only", () => {
    const v = deriveView(with_({ status_category: "started", confirmation: null }), null);
    expect(v).toEqual({ banner: null, showConfirmation: false, waitingOthers: false, showReply: true, keptText: null });
  });
  it("a resolved confirmation does not offer the choice again", () => {
    const v = deriveView(with_({ confirmation: conf("c1", "rejected"), status_category: "started" }), null);
    expect(v.showConfirmation).toBe(false);
    expect(v.showReply).toBe(true);
  });
  it("done or cancelled is read-only", () => {
    for (const cat of ["done", "cancelled"]) {
      const v = deriveView(with_({ status_category: cat, can_reply: false, confirmation: conf("c1", "confirmed") }), null);
      expect(v).toEqual({ banner: null, showConfirmation: false, waitingOthers: false, showReply: false, keptText: null });
    }
  });
  it("thanks only when our confirmation id is confirmed", () => {
    const done = with_({ status_category: "done", can_reply: false, confirmation: conf("c1", "confirmed") });
    expect(deriveView(done, { kind: "confirm", confirmationId: "c1" }).banner).toBe("thanks");
  });
  it("a stale or duplicate confirm is 'sudah dijawab', never thanks", () => {
    const newer = with_({ confirmation: conf("c2", "confirmed"), can_reply: false, status_category: "done" });
    expect(deriveView(newer, { kind: "confirm", confirmationId: "c1" }).banner).toBe("answered");
    const rejected = with_({ confirmation: conf("c1", "rejected"), status_category: "started" });
    expect(deriveView(rejected, { kind: "confirm", confirmationId: "c1" }).banner).toBe("answered");
    const expired = with_({ confirmation: conf("c1", "expired"), status_category: "started" });
    expect(deriveView(expired, { kind: "confirm", confirmationId: "c1" }).banner).toBe("answered");
    expect(deriveView(with_({ confirmation: null }), { kind: "confirm", confirmationId: "c1" }).banner).toBe("answered");
  });
  it("after a reject: thank-you note and the reply box", () => {
    const r = with_({ status_category: "started", confirmation: conf("c1", "rejected") });
    expect(deriveView(r, { kind: "reject", confirmationId: "c1", text: "x" })).toEqual({ banner: "rejected", showConfirmation: false, waitingOthers: false, showReply: true, keptText: null });
  });
  it("a reject that lost a race is 'sudah dijawab'", () => {
    const r = with_({ status_category: "done", can_reply: false, confirmation: conf("c1", "confirmed") });
    expect(deriveView(r, { kind: "reject", confirmationId: "c1", text: "x" }).banner).toBe("answered");
  });
  it("a reject that lost a race keeps the typed text: in the reply box while replies are open", () => {
    // The developer moved the card back to In Progress meanwhile.
    const moved = with_({ status_category: "started", confirmation: conf("c1", "cancelled") });
    expect(deriveView(moved, { kind: "reject", confirmationId: "c1", text: "Totalnya salah" })).toEqual({
      banner: "answered", showConfirmation: false, waitingOthers: false, showReply: true, keptText: "Totalnya salah",
    });
    // A new round started meanwhile: the new choice AND the reply box with the text.
    const newer = with_({ confirmation: conf("c2", "pending") });
    expect(deriveView(newer, { kind: "reject", confirmationId: "c1", text: "Totalnya salah" })).toEqual({
      banner: "answered", showConfirmation: true, waitingOthers: false, showReply: true, keptText: "Totalnya salah",
    });
  });
  it("a reject that lost a race on a closed request keeps the text read-only", () => {
    const closed = with_({ status_category: "done", can_reply: false, confirmation: conf("c1", "expired") });
    expect(deriveView(closed, { kind: "reject", confirmationId: "c1", text: "Totalnya salah" })).toEqual({
      banner: "answered", showConfirmation: false, waitingOthers: false, showReply: false, keptText: "Totalnya salah",
    });
  });
  it("a successful reject keeps nothing", () => {
    const r = with_({ status_category: "started", confirmation: conf("c1", "rejected") });
    expect(deriveView(r, { kind: "reject", confirmationId: "c1", text: "x" }).keptText).toBeNull();
  });
  it("after a reply: a sent note and the box stays", () => {
    const r = with_({ status_category: "started", confirmation: null });
    expect(deriveView(r, { kind: "reply" })).toEqual({ banner: "replied", showConfirmation: false, waitingOthers: false, showReply: true, keptText: null });
  });
});

describe("errorText", () => {
  it("shows the server's Indonesian message for 4xx", () => {
    expect(errorText(new ApiError(409, "item_closed", "Permintaan ini sudah ditutup"))).toBe("Permintaan ini sudah ditutup");
    expect(errorText(new ApiError(429, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."))).toContain("Terlalu banyak");
  });
  it("a project busy with an import says so: nothing was stored, sending again is safe", () => {
    expect(errorText(new ApiError(503, "project_busy", "Proyek sedang sibuk. Coba lagi sebentar."))).toBe("Proyek sedang sibuk. Coba lagi sebentar.");
  });
  it("network and timeout errors get the generic retry line", () => {
    expect(errorText(new ApiError(0, "network", "x"))).toBe(MSG_NETWORK);
    expect(errorText(new ApiError(0, "timeout", "x"))).toBe(MSG_NETWORK);
    expect(errorText(new TypeError("boom"))).toBe(MSG_NETWORK);
  });
});

describe("checkComment", () => {
  it("requires text, trims, and caps at 5000 characters", () => {
    expect(checkComment("  ", "Wajib")).toEqual({ ok: false, error: "Wajib" });
    expect(checkComment("  halo \n", "Wajib")).toEqual({ ok: true, value: "halo" });
    expect(checkComment("a".repeat(5001), "Wajib").ok).toBe(false);
    expect(checkComment("😀".repeat(5000), "Wajib").ok).toBe(true);
  });
});

describe("statusLabel", () => {
  it("never shows internal names", () => {
    expect(statusLabel("unstarted")).toBe("Belum dikerjakan");
    expect(statusLabel("backlog")).toBe("Belum dikerjakan");
    expect(statusLabel("started")).toBe("Sedang dikerjakan");
    expect(statusLabel("review")).toBe("Sedang diperiksa");
    expect(statusLabel("awaiting_confirmation")).toBe("Menunggu konfirmasi Anda");
    expect(statusLabel("done")).toBe("Selesai");
    expect(statusLabel("cancelled")).toBe("Dibatalkan");
  });
});

describe("formatDeadline", () => {
  it("is Asia/Jakarta with WIB", () => {
    expect(formatDeadline("2026-12-18T03:30:00Z")).toMatch(/18 Desember 2026.*10[.:]30 WIB/);
    expect(formatDeadline("nope")).toBe("");
  });
});
