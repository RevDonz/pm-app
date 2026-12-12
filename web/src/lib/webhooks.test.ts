import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { ApiError } from "./api";
import {
  adviceText,
  changeOf,
  deliveryEventText,
  deliveryOk,
  deliveryStatusText,
  dismissGap,
  EVENT_GROUPS,
  eventTypesText,
  failingText,
  gapDismissed,
  gapReasonText,
  gapText,
  hostOf,
  mergeDraft,
  ownerLostText,
  pausedText,
  pendingCount,
  queueText,
  retryText,
  stateChip,
  statusNote,
  toDraft,
  webhookErrorText,
  type Delivery,
  type WebhookDTO,
} from "./webhooks";

const hook = (over: Partial<WebhookDTO> = {}): WebhookDTO => ({
  id: "w1", project_id: "p1", url: "https://bot.contoh.id/hook?k=1", description: null, event_types: null, state: "active", paused_reason: null,
  retrying: false, owner: { id: "u1", name: "Budi" }, last_seq: 10, project_seq: 10, pending: 0, last_status: null, last_error: null,
  last_delivered_at: null, failing_since: null, next_attempt_at: null, attempt: 0, gap: null, created_at: "2026-12-01T00:00:00Z", ...over,
});
const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  id: "d1", delivery_id: "w1.11.abcd", seq: 11, event_type: "item.updated", attempt: 1, status: 200, error_kind: null, error: null, duration_ms: 42,
  at: "2026-12-12T03:00:00Z", ...over,
});
afterEach(() => localStorage.clear());

test("stateChip: active with attempt>0 is 'Mencoba ulang' with the warning tone", () => {
  expect(stateChip(hook())).toEqual({ label: "Aktif", tone: "success" });
  expect(stateChip(hook({ attempt: 2, retrying: true }))).toEqual({ label: "Mencoba ulang", tone: "warning" });
  expect(stateChip(hook({ state: "paused", attempt: 2 }))).toEqual({ label: "Dijeda", tone: "neutral" });
  expect(stateChip(hook({ state: "failing", attempt: 14 }))).toEqual({ label: "Gagal, dihentikan", tone: "danger" });
  expect(stateChip(hook({ state: "owner_lost" }))).toEqual({ label: "Pemilik kehilangan akses", tone: "danger" });
});

test("retryText and pausedText copy, including 'Dijeda setelah pemulihan database. Periksa URL, lalu Lanjutkan.'", () => {
  const retrying = hook({ attempt: 3, last_error: "HTTP 500", next_attempt_at: "2026-12-12T07:32:10Z" });
  expect(retryText(retrying)).toBe("Percobaan ke-3 gagal (HTTP 500). Dicoba lagi 14.32.");
  // The blocked text brings its own full stop.
  expect(retryText({ ...retrying, last_error: "Alamat tujuan diblokir." })).toBe("Percobaan ke-3 gagal (Alamat tujuan diblokir). Dicoba lagi 14.32.");
  expect(retryText({ ...retrying, next_attempt_at: null })).toBe("Percobaan ke-3 gagal (HTTP 500).");
  expect(pausedText(hook({ state: "paused", paused_reason: "gone" }))).toBe("Penerima menjawab 410 (sudah tidak ada).");
  expect(pausedText(hook({ state: "paused", paused_reason: "restore" }))).toBe("Dijeda setelah pemulihan database. Periksa URL, lalu Lanjutkan.");
  expect(pausedText(hook({ state: "paused", paused_reason: "owner_reset" }))).toBe("Dijeda karena password pemilik (Budi) direset. Periksa URL, lalu Lanjutkan.");
  expect(pausedText(hook({ state: "paused", paused_reason: "admin" }))).toBeNull();
});

test("statusNote: the note under the state, also an error of an active webhook that is not retrying", () => {
  expect(statusNote(hook())).toBeNull();
  expect(statusNote(hook({ attempt: 1, last_error: "Waktu habis", next_attempt_at: "2026-12-12T07:32:10Z" }))).toBe("Percobaan ke-1 gagal (Waktu habis). Dicoba lagi 14.32.");
  expect(statusNote(hook({ last_error: "Pengiriman tertunda karena gangguan di server." }))).toBe("Pengiriman tertunda karena gangguan di server.");
  expect(statusNote(hook({ last_error: "HTTP 500" }))).toBe("Pengiriman terakhir gagal (HTTP 500).");
  expect(statusNote(hook({ state: "paused", paused_reason: "gone" }))).toBe("Penerima menjawab 410 (sudah tidak ada).");
  expect(statusNote(hook({ state: "failing", last_error: "HTTP 500" }))).toBeNull(); // the banner says it
});

test("deliveryStatusText for 500, timeout, connect, blocked_address, redirect, and a ping", () => {
  expect(deliveryStatusText(delivery({ status: 500, error_kind: "http", error: "HTTP 500" }))).toBe("500");
  expect(deliveryStatusText(delivery({ status: null, error_kind: "timeout" }))).toBe("Waktu habis");
  expect(deliveryStatusText(delivery({ status: null, error_kind: "connect" }))).toBe("Gagal tersambung");
  expect(deliveryStatusText(delivery({ status: null, error_kind: "blocked_address" }))).toBe("Alamat tujuan diblokir.");
  expect(deliveryStatusText(delivery({ status: 302, error_kind: "redirect" }))).toBe("Redirect tidak diikuti");
  expect(deliveryEventText(delivery({ event_type: "webhook.ping", seq: null }))).toBe("Ping");
  expect(deliveryEventText(delivery())).toBe("item.updated");
  expect(deliveryOk(delivery({ status: 204 }))).toBe(true);
  expect(deliveryOk(delivery({ status: 500, error_kind: "http" }))).toBe(false);
});

test("attempt 0 is an event that could not be read: skipped, never sent", () => {
  const d = delivery({ attempt: 0, status: null, error: "Isi event tidak bisa dibaca; event dilewati." });
  expect(deliveryStatusText(d)).toBe("Tidak terbaca, dilewati");
  expect(deliveryOk(d)).toBe(false);
});

test("adviceText: what to do about the last failure; nothing after a success", () => {
  expect(adviceText(undefined)).toBeNull();
  expect(adviceText(delivery())).toBeNull();
  for (const d of [
    delivery({ status: 500, error_kind: "http" }),
    delivery({ status: 404, error_kind: "http" }),
    delivery({ status: null, error_kind: "timeout" }),
    delivery({ status: null, error_kind: "connect" }),
    delivery({ status: null, error_kind: "blocked_address" }),
    delivery({ status: 302, error_kind: "redirect" }),
    delivery({ attempt: 0, status: null }),
  ])
    expect(adviceText(d), JSON.stringify(d)).toMatch(/\.$/);
});

test("pending: 1000 is the cap", () => {
  expect(pendingCount(3)).toBe("3");
  expect(pendingCount(1000)).toBe("1000+");
  expect(queueText(hook({ pending: 3 }))).toBe("Antrean 3 event");
  expect(queueText(hook({ pending: 1000 }))).toBe("Antrean 1000+ event");
  expect(queueText(hook())).toBeNull();
});

test("banner texts", () => {
  expect(gapReasonText("pruned")).toBe("terlalu lama tertunda");
  expect(gapReasonText("restore")).toBe("database dipulihkan dari backup");
  expect(gapReasonText("skipped")).toBe("dilewati oleh admin");
  expect(failingText(hook({ state: "failing", failing_since: "2026-12-11T20:05:00Z", last_error: "Gagal tersambung" }))).toBe(
    "Pengiriman gagal sejak 12 Des 2026 03.05 WIB: Gagal tersambung. Event yang tertunda disimpan paling lama 37 hari sejak terjadi; setelah itu dilewati.",
  );
  expect(ownerLostText(hook())).toBe("Pemilik webhook (Budi) tidak lagi punya akses ke proyek ini. Pengiriman dihentikan.");
});

test("gap banner: exact text, dismissed per device, gone after a successful delivery", () => {
  const gap = { from_seq: 11, to_seq: 42, reason: "skipped" as const, at: "2026-12-12T03:00:00Z" };
  const w = hook({ gap });
  expect(gapText(gap)).toBe("Event #11–#42 tidak terkirim (dilewati oleh admin). Penerima sebaiknya menyinkronkan ulang lewat API.");
  expect(gapDismissed(w)).toBe(false);
  dismissGap(w);
  expect(gapDismissed(w)).toBe(true);
  expect(localStorage.getItem("pm.webhookGap.w1.42")).not.toBeNull();
  // A later gap is new; the api drops `gap` after the first delivery past it.
  expect(gapDismissed(hook({ gap: { ...gap, to_seq: 43 } }))).toBe(false);
  expect(gapDismissed(hook())).toBe(true);
});

describe("event types", () => {
  test("event picker groups cover every type of EventTypesV1 exactly once", () => {
    // The api's own list, read from its source.
    const api = path.resolve(__dirname, "../../../api/internal");
    const dto = readFileSync(path.join(api, "webhooks/dto.go"), "utf8");
    const list = /var EventTypesV1 = \[\]string\{([^}]*)\}/.exec(dto)![1];
    const names = new Map<string, string>();
    for (const src of [dto, ...["types.go", "events.go", "emit.go"].map((f) => { try { return readFileSync(path.join(api, "events", f), "utf8"); } catch { return ""; } })])
      for (const m of src.matchAll(/^\s*(\w+)\s*=\s*"([a-z_]+\.[a-z_]+)"/gm)) names.set(m[1], m[2]);
    const want = list.split(",").map((s) => s.replace(/\/\/.*$/gm, "").trim()).filter(Boolean).map((s) => names.get(s.replace(/^events\./, "")) ?? `? ${s}`);
    expect(want.length).toBeGreaterThan(20);
    const ours = EVENT_GROUPS.flatMap((g) => g.types.map((t) => t.type));
    expect(new Set(ours).size).toBe(ours.length);
    expect([...ours].sort()).toEqual([...want].sort());
    expect(EVENT_GROUPS.map((g) => g.label)).toEqual(["Task", "Komentar", "Relasi", "Lampiran", "Status & Label", "Siklus & Modul", "Halaman", "Proyek"]);
  });

  test("eventTypesText", () => {
    expect(eventTypesText(null)).toBe("Semua event");
    expect(eventTypesText(["item.created", "item.updated"])).toBe("2 jenis event");
  });
});

describe("form", () => {
  test("changeOf sends only what was changed", () => {
    const w = hook({ description: "Bot", event_types: ["item.created"] });
    const base = toDraft(w);
    expect(changeOf(base, base)).toEqual({});
    expect(changeOf(base, { ...base, description: "" })).toEqual({ description: null });
    expect(changeOf(base, { ...base, url: " https://lain.contoh.id " })).toEqual({ url: "https://lain.contoh.id" });
    expect(changeOf(base, { ...base, eventTypes: null })).toEqual({ event_types: null });
    // Order and spaces are no change.
    expect(changeOf(toDraft(hook({ event_types: ["item.created", "item.updated"] })), { ...toDraft(hook()), eventTypes: ["item.updated", "item.created"] })).toEqual({});
  });

  test("mergeDraft: a colleague's change fills an untouched field and is named at a touched one", () => {
    const base = toDraft(hook({ description: "Lama" }));
    const mine = { ...base, description: "Punyaku" };
    const theirs = toDraft(hook({ description: "Punya Budi", url: "https://baru.contoh.id" }));
    const m = mergeDraft(base, mine, theirs);
    expect(m.draft).toEqual({ ...theirs, description: "Punyaku" });
    expect(m.taken).toEqual(["url"]);
    expect(m.conflicts).toEqual(["description"]);
    expect(changeOf(theirs, m.draft)).toEqual({ description: "Punyaku" });
    // Nothing new, or the same change made twice: nothing to say.
    expect(mergeDraft(base, mine, base)).toEqual({ draft: mine, taken: [], conflicts: [] });
    expect(mergeDraft(base, mine, mine)).toEqual({ draft: mine, taken: [], conflicts: [] });
  });

  test("webhookErrorText puts the api's message at its field", () => {
    const e = (status: number, code: string, message = "pesan") => webhookErrorText(new ApiError(status, code, message));
    expect(e(422, "invalid_webhook_url")).toEqual({ url: "pesan" });
    expect(e(422, "webhook_url_rejected")).toEqual({ url: "pesan" });
    expect(e(422, "invalid_description")).toEqual({ description: "pesan" });
    expect(e(422, "invalid_event_types")).toEqual({ events: "pesan" });
    for (const [s, c] of [[409, "too_many_webhooks"], [409, "webhook_owner_lost"], [422, "invalid_state"], [422, "invalid_resume_from"], [429, "rate_limited"], [503, "project_busy"], [404, "webhook_not_found"]] as const)
      expect(e(s, c)).toEqual({ form: "pesan" });
    expect(webhookErrorText(new ApiError(0, "timeout", "x")).form).toContain("Koneksi terputus");
  });
});

test("hostOf", () => {
  expect(hostOf("https://bot.contoh.id:8443/hook?token=x")).toBe("bot.contoh.id:8443");
  expect(hostOf("bukan url")).toBe("bukan url");
});
