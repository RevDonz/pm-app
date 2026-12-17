import { describe, expect, it } from "vitest";
import { activityText, formatJakarta, relativeTime, sortActivity, type ActivityCtx } from "./activity";
import type { Activity } from "./types";

const ctx: ActivityCtx = {
  members: [
    { id: "u1", name: "Andi", handle: "andi", avatar_color: "#000", role: "member" },
    { id: "u2", name: "Budi Santoso", handle: "budi", avatar_color: "#000", role: "member" },
  ],
  statuses: [
    { id: "s1", name: "In Progress", category: "started", position: 1, color: "#000" },
    { id: "s2", name: "Done", category: "done", position: 2, color: "#000" },
  ],
  labels: [{ id: "l1", project_id: "p", name: "Urgent-Bug", color: "#000" }],
};

const row = (kind: string, data: unknown = null, over: Partial<Activity> = {}): Activity => ({
  id: "a1",
  item_id: "i1",
  actor_user_id: "u1",
  actor_label: "Andi",
  kind,
  data,
  created_at: "2026-12-10T03:00:00Z",
  ...over,
});

const sys = { actor_user_id: null, actor_label: "Sistem" };

describe("activityText", () => {
  const table: [string, Activity, string][] = [
    ["created", row("created"), "Andi membuat task ini"],
    ["imported", row("imported"), "Andi mengimpor task ini"],
    ["title_changed", row("title_changed", { from: "Lama", to: "Baru" }), 'Andi mengubah judul dari "Lama" menjadi "Baru"'],
    ["status_changed (snapshot name)", row("status_changed", { from: { id: "s2", name: "x" }, to: { id: "s1", name: "x" } }), "Andi memindahkan ke In Progress"],
    ["status_changed (deleted status falls back to data)", row("status_changed", { to: { id: "gone", name: "Lama" } }), "Andi memindahkan ke Lama"],
    ["priority_changed", row("priority_changed", { from: "none", to: "urgent" }), "Andi mengubah prioritas dari Tidak ada menjadi Mendesak"],
    ["assignee_added", row("assignee_added", { user_id: "u2" }), "Andi menambahkan Budi Santoso sebagai penerima tugas"],
    ["assignee_added (unknown user)", row("assignee_added", { user_id: "zz" }), "Andi menambahkan seorang anggota sebagai penerima tugas"],
    ["assignee_removed", row("assignee_removed", { user_id: "u2" }), "Andi menghapus Budi Santoso dari penerima tugas"],
    ["label_added", row("label_added", { label_id: "l1", name: "x" }), 'Andi menambahkan label "Urgent-Bug"'],
    ["label_added (deleted label uses data)", row("label_added", { label_id: "gone", name: "Lawas" }), 'Andi menambahkan label "Lawas"'],
    ["label_removed", row("label_removed", { label_id: "l1", name: "x" }), 'Andi menghapus label "Urgent-Bug"'],
    ["due_changed set", row("due_changed", { from: null, to: "2026-12-25" }), "Andi menetapkan tenggat 25 Des 2026"],
    ["due_changed change", row("due_changed", { from: "2026-12-25", to: "2027-01-02" }), "Andi mengubah tenggat dari 25 Des 2026 menjadi 2 Jan 2027"],
    ["due_changed clear", row("due_changed", { from: "2026-12-25", to: null }), "Andi menghapus tenggat"],
    ["start_changed set", row("start_changed", { from: null, to: "2026-12-14" }), "Andi menetapkan tanggal mulai 14 Des 2026"],
    ["start_changed change", row("start_changed", { from: "2026-12-14", to: "2026-12-16" }), "Andi mengubah tanggal mulai dari 14 Des 2026 menjadi 16 Des 2026"],
    ["start_changed clear", row("start_changed", { from: "2026-12-14", to: null }), "Andi menghapus tanggal mulai"],
    ["estimate_changed set", row("estimate_changed", { from: null, to: 3 }), "Andi menetapkan estimasi 3 poin"],
    ["estimate_changed change", row("estimate_changed", { from: 3, to: 0 }), "Andi mengubah estimasi dari 3 menjadi 0 poin"],
    ["estimate_changed clear", row("estimate_changed", { from: 5, to: null }), "Andi menghapus estimasi"],
    ["parent_changed set", row("parent_changed", { from: null, to: { id: "p", key: "BIL-140" } }), "Andi menjadikan task ini sub-task dari BIL-140"],
    ["parent_changed move", row("parent_changed", { from: { id: "p", key: "BIL-140" }, to: { id: "q", key: "BIL-150" } }), "Andi memindahkan task ini dari BIL-140 ke induk BIL-150"],
    ["parent_changed clear", row("parent_changed", { from: { id: "p", key: "BIL-140" }, to: null }), "Andi melepas task ini dari induk BIL-140"],
    [
      "requester_changed set",
      row("requester_changed", { from: { name: "", email: "" }, to: { name: "Sari", email: "sari@x.id" } }),
      "Andi menetapkan pemohon Sari (sari@x.id)",
    ],
    [
      "requester_changed change",
      row("requester_changed", { from: { name: "Sari", email: "sari@x.id" }, to: { name: "Tono", email: "tono@x.id" } }),
      "Andi mengubah pemohon dari Sari menjadi Tono",
    ],
    [
      "requester_changed clear",
      row("requester_changed", { from: { name: "Sari", email: "sari@x.id" }, to: { name: "", email: "" } }),
      "Andi menghapus pemohon",
    ],
    ["type_changed", row("type_changed", { from: "task", to: "bug" }), "Andi mengubah tipe dari Task menjadi 🐞 Bug"],
    ["comment_added", row("comment_added", { comment_id: "c1", to_requester: false }), "Andi berkomentar"],
    ["comment_added to requester", row("comment_added", { comment_id: "c1", to_requester: true }), "Andi berkomentar dan mengirimnya ke pemohon"],
    [
      "comment_added to requester, email skipped",
      row("comment_added", { comment_id: "c1", to_requester: true, requester_email_status: "skipped" }),
      "Andi berkomentar untuk pemohon; emailnya tidak dikirim (batas harian)",
    ],
    [
      "requester_email_skipped",
      row("requester_email_skipped", { email_kind: "cancelled", reason: "daily_limit" }, sys),
      "Email ke pemohon tidak dikirim: batas harian tercapai.",
    ],
    ["confirmation_sent", row("confirmation_sent", { round: 1, to: "sari@x.id" }), "Andi meminta konfirmasi dari sari@x.id"],
    ["confirmation_sent round 2", row("confirmation_sent", { round: 2, to: "sari@x.id" }), "Andi meminta konfirmasi dari sari@x.id (putaran 2)"],
    ["confirmation_confirmed", row("confirmation_confirmed", { round: 1 }, { actor_user_id: null, actor_label: "Sari" }), "Sari mengonfirmasi pekerjaan selesai"],
    ["confirmation_rejected", row("confirmation_rejected", { round: 1 }, { actor_user_id: null, actor_label: "Sari" }), "Sari menolak konfirmasi dan meminta perbaikan"],
    [
      "confirmation_expired",
      row("confirmation_expired", { reason: "ditutup otomatis, tidak ada respons pemohon" }, sys),
      "Sistem: ditutup otomatis, tidak ada respons pemohon",
    ],
    ["confirmation_sent several", row("confirmation_sent", { round: 1, to: "sari@x.id", count: 3 }), "Email konfirmasi dikirim ke 3 pemohon"],
    ["confirmation_sent several round 2", row("confirmation_sent", { round: 2, to: "sari@x.id", count: 2 }), "Email konfirmasi dikirim ke 2 pemohon (putaran 2)"],
    ["confirmation_sent count 1", row("confirmation_sent", { round: 1, to: "sari@x.id", count: 1 }), "Andi meminta konfirmasi dari sari@x.id"],
    ["confirmation_acknowledged", row("confirmation_acknowledged", { confirmed: 2, total: 3 }, { actor_user_id: null, actor_label: "Sari" }), "Sari mengonfirmasi (2 dari 3)"],
    ["confirmation_acknowledged without counts", row("confirmation_acknowledged", {}, { actor_user_id: null, actor_label: "Sari" }), "Sari mengonfirmasi"],
    ["confirmation_confirmed last of several", row("confirmation_confirmed", { total: 3 }, { actor_user_id: null, actor_label: "Budi" }), "Budi mengonfirmasi pekerjaan selesai (semua 3 pemohon sudah mengonfirmasi)"],
    ["confirmation_confirmed with reason", row("confirmation_confirmed", { reason: "pemohon yang belum menjawab dihapus dari daftar", total: 2 }, sys), "Sistem: pemohon yang belum menjawab dihapus dari daftar"],
    ["confirmation_rejected of several", row("confirmation_rejected", { confirmed: 1, total: 3 }, { actor_user_id: null, actor_label: "Budi" }), "Budi menolak konfirmasi dan meminta perbaikan (1 dari 3 sudah mengonfirmasi)"],
    ["confirmation_expired of several", row("confirmation_expired", { reason: "ditutup otomatis (1 dari 2 sudah mengonfirmasi)", confirmed: 1, total: 2 }, sys), "Sistem: ditutup otomatis (1 dari 2 sudah mengonfirmasi)"],
    ["requester_added", row("requester_added", { name: "Budi", email: "budi@x.id" }), "Andi menambahkan pemohon Budi (budi@x.id)"],
    ["requester_removed", row("requester_removed", { name: "Budi", email: "budi@x.id" }), "Andi menghapus pemohon Budi (budi@x.id)"],
    ["requester_email_skipped with name", row("requester_email_skipped", { requester: "Budi" }, sys), "Email ke pemohon Budi tidak dikirim: batas harian tercapai."],
    ["confirmation_expired without reason", row("confirmation_expired", {}, sys), "Sistem: konfirmasi kedaluwarsa"],
    ["closed_without_confirmation", row("closed_without_confirmation", { reason: "Pemohon tidak bisa dihubungi" }), "Andi menutup tanpa konfirmasi pemohon: Pemohon tidak bisa dihubungi"],
    ["closed_without_confirmation without reason", row("closed_without_confirmation", {}), "Andi menutup tanpa konfirmasi pemohon"],
    ["email_failed", row("email_failed", { kind: "awaiting", to: "sari@x.id" }, sys), "Sistem: email ke sari@x.id gagal terkirim"],
    ["unknown kind", row("something_new"), "Andi mengubah task ini"],
  ];
  it.each(table)("%s", (_name, r, want) => {
    expect(activityText(r, ctx)).toBe(want);
  });

  it("covers every kind the server logs", () => {
    const kinds = new Set(table.map(([, r]) => r.kind));
    for (const k of [
      "created", "title_changed", "status_changed", "priority_changed", "assignee_added", "assignee_removed",
      "label_added", "label_removed", "due_changed", "requester_changed", "type_changed", "comment_added",
      "confirmation_sent", "confirmation_confirmed", "confirmation_rejected", "confirmation_expired",
      "closed_without_confirmation", "email_failed", "imported", "start_changed", "estimate_changed", "parent_changed",
      "requester_email_skipped", "requester_added", "requester_removed", "confirmation_acknowledged",
    ]) {
      expect(kinds.has(k), k).toBe(true);
    }
  });

  // --- T31: the intake actions (spec §5.5)
  it("intake: accepted, declined (with its reason), duplicate, snoozed, reopened (also by the system)", () => {
    expect(activityText(row("intake_accepted"), ctx)).toBe("Andi menerima permintaan ini ke papan");
    expect(activityText(row("intake_declined"), ctx)).toBe("Andi menolak permintaan ini");
    expect(activityText(row("intake_declined", { reason: "Sudah ada" }), ctx)).toBe("Andi menolak permintaan ini: Sudah ada");
    expect(activityText(row("intake_duplicate", { item: { id: "x", key: "BIL-9" } }), ctx)).toBe("Andi menandai permintaan ini sebagai duplikat dari BIL-9");
    expect(activityText(row("intake_duplicate", null), ctx)).toBe("Andi menandai permintaan ini sebagai duplikat");
    expect(activityText(row("intake_snoozed", { until: "2026-12-22" }), ctx)).toBe("Andi menunda permintaan ini sampai Sel, 22 Des");
    expect(activityText(row("intake_snoozed", null), ctx)).toBe("Andi menunda permintaan ini");
    expect(activityText(row("intake_reopened", null, sys), ctx)).toBe("Sistem membuka lagi permintaan ini");
  });
  // --- end T31

  it("names the actor from the snapshot when the stored label is missing, else 'Sistem'", () => {
    expect(activityText(row("created", null, { actor_label: null }), ctx)).toBe("Andi membuat task ini");
    expect(activityText(row("created", null, { actor_user_id: null, actor_label: null }), ctx)).toBe("Sistem membuat task ini");
  });

  it("survives malformed data", () => {
    expect(activityText(row("status_changed", "oops"), ctx)).toBe("Andi memindahkan task ini");
    expect(activityText(row("due_changed", null), ctx)).toBe("Andi mengubah tenggat");
    expect(activityText(row("start_changed", null), ctx)).toBe("Andi mengubah tanggal mulai");
    expect(activityText(row("estimate_changed", "x"), ctx)).toBe("Andi mengubah estimasi");
    expect(activityText(row("parent_changed", null), ctx)).toBe("Andi mengubah induk task ini");
  });
});

describe("relativeTime", () => {
  const at = (s: string) => Date.parse(s);
  const now = at("2026-12-10T03:10:00Z");
  it.each([
    ["2026-12-10T03:09:50Z", "baru saja"],
    ["2026-12-10T03:08:00Z", "2 menit lalu"],
    ["2026-12-10T01:10:00Z", "2 jam lalu"],
    ["2026-12-08T03:10:00Z", "2 hari lalu"],
    ["2026-12-10T03:10:30Z", "baru saja"], // slightly ahead: clock skew
  ])("%s", (iso, want) => {
    expect(relativeTime(iso, now)).toBe(want);
  });
  it("falls back to a date after 30 days", () => {
    expect(relativeTime("2026-10-01T03:10:00Z", now)).toBe("1 Okt 2026");
  });
});

describe("formatJakarta", () => {
  it("renders Asia/Jakarta (UTC+7)", () => {
    expect(formatJakarta("2026-12-10T20:05:00Z")).toBe("11 Des 2026 03.05 WIB");
  });
});

describe("sortActivity", () => {
  it("orders by instant across zones, then by id", () => {
    const rows = [
      row("created", null, { id: "z-late", created_at: "2026-12-10T05:00:00Z" }), // 12:00 WIB
      row("created", null, { id: "b-early", created_at: "2026-12-10T11:59:59.999999+07:00" }),
      row("created", null, { id: "a-tie", created_at: "2026-12-10T12:00:00+07:00" }), // same instant as z-late
    ];
    expect(sortActivity(rows).map((r) => r.id)).toEqual(["b-early", "a-tie", "z-late"]);
  });
});
