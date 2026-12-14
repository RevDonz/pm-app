import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { isTaskPanel } from "@/lib/shortcuts";
import { getSnackbar } from "@/lib/snackbar";
import type { User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import type { Delivery, WebhookDTO } from "@/lib/webhooks";
import { WebhookSettings } from "./WebhookSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const me: User = {
  id: "u1", email: "a@x.test", name: "Andi", handle: "andi", role: "admin", avatar_color: "#047857",
  theme: "light", email_notifications: true, email_notify_kinds: [],
};
const hook = (over: Partial<WebhookDTO> = {}): WebhookDTO => ({
  id: "w1", project_id: "p1", url: "https://bot.contoh.id/hook", description: "Bot", event_types: null, state: "active", paused_reason: null,
  retrying: false, owner: { id: "u1", name: "Andi" }, last_seq: 10, project_seq: 10, pending: 0, last_status: null, last_error: null,
  last_delivered_at: null, failing_since: null, next_attempt_at: null, attempt: 0, gap: null, created_at: "2026-12-01T00:00:00Z", ...over,
});
const SECRET = "whsec_contoh-rahasia-untuk-test";

type Init = { method: string; json?: Record<string, unknown> };
let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let list: WebhookDTO[];
let log: Delivery[];
let write: (path: string, init: Init) => Promise<unknown>;
let writes: [string, string, unknown][];
beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  localStorage.clear();
  list = [hook()];
  log = [];
  writes = [];
  write = async () => undefined;
  mocks.apiFetch.mockReset().mockImplementation(async (path: string, init?: Init) => {
    if (init?.method) {
      writes.push([init.method, path, init.json]);
      return write(path, init);
    }
    if (path === "/api/projects/p1/webhooks") return { webhooks: list };
    if (path.endsWith("/deliveries")) return { deliveries: log };
    throw new Error(`unexpected ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  qc.clear();
  host.remove();
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
async function render() {
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <UserProvider value={me}>
          <WebhookSettings projectId="p1" />
        </UserProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
const dialog = (title: string) => dialogs().find((d) => document.getElementById(d.getAttribute("aria-labelledby") ?? "")?.textContent === title);
const button = (name: string | RegExp, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => {
    const n = b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "";
    return typeof name === "string" ? n === name : name.test(n);
  });
const click = async (el: HTMLElement | null | undefined) => {
  await act(async () => el!.click());
  await settle();
};
const field = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim().startsWith(label))!;
  return (l.htmlFor ? document.getElementById(l.htmlFor) : l.querySelector("input")) as HTMLInputElement;
};
function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const reload = async () => {
  await act(async () => void (await qc.invalidateQueries()));
  await settle();
};
const openDetail = () => click(button(/bot\.contoh\.id/));
const DETAIL = "Webhook ke bot.contoh.id";

describe("list", () => {
  test("empty, failed, limit of 10", async () => {
    list = [];
    await render();
    expect(host.textContent).toContain("Belum ada webhook.");
    list = Array.from({ length: 10 }, (_, i) => hook({ id: `w${i}` }));
    await reload();
    expect(button("Tambah webhook")!.disabled).toBe(true);
    expect(document.getElementById(button("Tambah webhook")!.getAttribute("aria-describedby")!)!.textContent).toContain("Maksimal 10 webhook per proyek.");
  });

  test("a failed load: 'Webhook tidak bisa dimuat.'", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "x"));
    await render();
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("Webhook tidak bisa dimuat.");
    await click(button("Coba lagi"));
    expect(host.textContent).toContain("Belum pernah terkirim");
  });

  test("the gap banner closes for this device, and goes when the api drops the gap", async () => {
    const gap = { from_seq: 11, to_seq: 42, reason: "pruned" as const, at: null };
    list = [hook({ gap })];
    await render();
    const text = "Event #11–#42 tidak terkirim (terlalu lama tertunda). Penerima sebaiknya menyinkronkan ulang lewat API.";
    expect(host.textContent).toContain(text);
    list = [hook()];
    await reload();
    expect(host.textContent).not.toContain(text);
    list = [hook({ gap })];
    await reload();
    await click(button("Tutup pemberitahuan event yang tidak terkirim"));
    expect(host.textContent).not.toContain(text);
  });

  test("closing the gap banner keeps the focus on its webhook", async () => {
    list = [hook({ gap: { from_seq: 50, to_seq: 60, reason: "pruned", at: null } })];
    await render();
    const close = button("Tutup pemberitahuan event yang tidak terkirim");
    close!.focus();
    await click(close);
    expect(document.activeElement?.tagName).toBe("BUTTON");
    expect(document.activeElement?.textContent).toContain("Detail webhook");
  });
});

describe("focus and shortcuts", () => {
  test("the detail sheet is not taken for a task panel: single-key shortcuts stay off under it", async () => {
    await render();
    await openDetail();
    expect(isTaskPanel(dialog(DETAIL)!)).toBe(false);
  });

  test("resumed from the list's banner: the button goes with the banner, so the focus goes to the heading", async () => {
    list = [hook({ state: "failing", failing_since: "2026-12-12T03:00:00Z" })];
    await render();
    await click(button("Lanjutkan…"));
    write = async () => ({ webhook: hook() });
    await click(button("Lanjutkan", dialog("Lanjutkan pengiriman")!));
    list = [hook()];
    await reload();
    expect(document.activeElement?.id).toBe("webhook");
  });
});

describe("form", () => {
  test("adding: the api's URL error sits at the field; the secret lives only in its dialog", async () => {
    list = [];
    await render();
    await click(button("Tambah webhook"));
    await click(button("Simpan"));
    expect(dialog("Tambah webhook")!.textContent).toContain("URL wajib diisi.");
    type(field("URL"), "http://x");
    write = () => Promise.reject(new ApiError(422, "invalid_webhook_url", "URL harus diawali https://."));
    await click(button("Simpan"));
    expect(document.getElementById(`${field("URL").id}-error`)!.textContent).toBe("URL harus diawali https://.");
    type(field("URL"), "https://bot.contoh.id/hook");
    write = async () => {
      list = [hook()];
      return { webhook: hook(), secret: SECRET };
    };
    await click(button("Simpan"));
    expect(writes.at(-1)).toEqual(["POST", "/api/projects/p1/webhooks", { url: "https://bot.contoh.id/hook", description: null, event_types: null }]);
    expect(dialog("Webhook ditambahkan")!.textContent).toContain(SECRET);
    const cached = JSON.stringify([qc.getQueryCache().getAll().map((q) => q.state), qc.getMutationCache().getAll().map((m) => m.state)]);
    expect(cached).not.toContain(SECRET);
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
  });

  test("events: choosing none is refused; a group's box ticks its types", async () => {
    await render();
    await click(button("Tambah webhook"));
    type(field("URL"), "https://bot.contoh.id/hook");
    await click(field("Pilih event…"));
    await click(button("Simpan"));
    expect(dialog("Tambah webhook")!.textContent).toContain("Pilih minimal satu event.");
    await click(field("Komentar"));
    await click(field("Ditulis")); // off again: the group is partly on
    expect(field("Komentar").indeterminate).toBe(true);
    write = async () => ({ webhook: hook(), secret: SECRET });
    await click(button("Simpan"));
    expect((writes.at(-1)![2] as { event_types: string[] }).event_types).toEqual(["comment.updated", "comment.deleted"]);
  });

  test("a colleague's change while the form is open: an untouched field follows, a touched one asks", async () => {
    await render();
    await openDetail();
    await click(button("Ubah"));
    type(field("Keterangan"), "Bot saya");
    // The other admin changed the URL and the same description.
    const theirs = hook({ url: "https://baru.contoh.id/hook", description: "Bot Budi" });
    list = [theirs];
    await click(button("Simpan"));
    expect(writes).toEqual([]);
    const d = dialog("Ubah webhook")!;
    expect(d.textContent).toContain("Admin lain baru saja mengubah URL webhook ini.");
    expect(d.textContent).toContain("Admin lain baru saja mengubahnya menjadi “Bot Budi”.");
    expect(field("URL").value).toBe("https://baru.contoh.id/hook");
    expect(field("Keterangan").value).toBe("Bot saya");
    write = async () => ({ webhook: { ...theirs, description: "Bot saya" } });
    await click(button("Simpan"));
    expect(writes).toEqual([["PATCH", "/api/webhooks/w1", { description: "Bot saya" }]]);
    expect(dialog("Ubah webhook")).toBeUndefined();
  });

  test("the webhook is gone while its form is open", async () => {
    await render();
    await openDetail();
    await click(button("Ubah"));
    list = [];
    await reload();
    expect(dialog("Ubah webhook")!.textContent).toContain("Webhook ini sudah dihapus admin lain.");
    expect(button("Simpan")!.disabled).toBe(true);
  });

  test("another admin's URL: the owner note, then 'putar rahasia sekarang' with the box ticked", async () => {
    list = [hook({ owner: { id: "u2", name: "Budi" } })];
    await render();
    await openDetail();
    await click(button("Ubah"));
    expect(dialog("Ubah webhook")!.textContent).not.toContain("Anda akan menjadi pemilik webhook ini.");
    type(field("URL"), "https://baru.contoh.id/hook");
    expect(dialog("Ubah webhook")!.textContent).toContain("Anda akan menjadi pemilik webhook ini.");
    write = async () => {
      list = [hook({ url: "https://baru.contoh.id/hook" })];
      return { webhook: list[0] };
    };
    await click(button("Simpan"));
    const rotate = dialog("Putar ulang rahasia webhook?")!;
    expect(rotate.textContent).toContain("sebaiknya putar rahasia sekarang");
    expect(field("Rahasia bocor").checked).toBe(true);
    write = async () => ({ secret: SECRET, previous_valid_until: null });
    await click(button("Putar ulang"));
    expect(writes.at(-1)).toEqual(["POST", "/api/webhooks/w1/rotate-secret", { immediate: true }]);
    expect(dialog("Rahasia baru")!.textContent).toContain("Rahasia lama sudah tidak berlaku.");
  });

  for (const [how, leave] of [["Simpan again", "Simpan"], ["Batal", "Batal"]]) {
    test(`a new URL whose answer got lost still offers a new secret (${how})`, async () => {
      await render();
      await openDetail();
      await click(button("Ubah"));
      type(field("URL"), "https://baru.contoh.id/hook");
      write = async () => {
        list = [hook({ url: "https://baru.contoh.id/hook" })];
        throw new ApiError(0, "timeout", "Server tidak merespons");
      };
      await click(button("Simpan"));
      await click(button(leave));
      expect(dialog("Putar ulang rahasia webhook?")).toBeDefined();
      expect(field("Rahasia bocor").checked).toBe(true);
    });
  }

  test("a lost answer for a URL that was not saved offers nothing on Batal", async () => {
    await render();
    await openDetail();
    await click(button("Ubah"));
    type(field("URL"), "https://baru.contoh.id/hook");
    write = () => Promise.reject(new ApiError(0, "timeout", "Server tidak merespons"));
    await click(button("Simpan"));
    await click(button("Batal"));
    expect(dialog("Ubah webhook")).toBeUndefined();
    expect(dialog("Putar ulang rahasia webhook?")).toBeUndefined();
  });
});

test("rotating: a lost answer says the secret may have changed unseen", async () => {
  await render();
  await openDetail();
  await click(button("Putar ulang rahasia"));
  write = () => Promise.reject(new ApiError(0, "timeout", "Server tidak merespons"));
  await click(button("Putar ulang"));
  expect(dialog("Putar ulang rahasia webhook?")!.textContent).toContain("Rahasia mungkin sudah diganti tanpa sempat tampil.");
  write = async () => ({ secret: SECRET, previous_valid_until: "2026-12-13T07:32:00Z" });
  await click(button("Putar ulang"));
  expect(dialog("Rahasia baru")!.textContent).toContain("Rahasia lama tetap berlaku sampai 13 Des 2026 14.32 WIB.");
});

describe("resume", () => {
  test("from the cursor by default, 1000 is '1000+', and 'now' warns about webhook.gap", async () => {
    list = [hook({ state: "failing", pending: 1000, failing_since: "2026-12-11T03:00:00Z", last_error: "HTTP 500", attempt: 14 })];
    await render();
    await click(button("Lanjutkan…"));
    const d = dialog("Lanjutkan pengiriman")!;
    expect(d.textContent).toContain("Kirim 1000+ event yang tertunda");
    expect(d.textContent).toContain("Penerima akan mendapat event webhook.gap.");
    expect(field("Kirim 1000+").checked).toBe(true);
    await click(field("Lewati event"));
    await click(button("Lanjutkan", d));
    expect(writes).toEqual([["POST", "/api/webhooks/w1/resume", { from: "now", take_over: false }]]);
    expect(dialog("Lanjutkan pengiriman")).toBeUndefined();
    expect(getSnackbar()?.text).toBe("Pengiriman dilanjutkan.");
  });

  test("owner_lost: the locked take-over box with the URL the data goes to", async () => {
    list = [hook({ state: "owner_lost", owner: { id: "u2", name: "Budi" }, pending: 2 })];
    await render();
    expect(host.textContent).toContain("Pemilik webhook (Budi) tidak lagi punya akses ke proyek ini. Pengiriman dihentikan.");
    await click(button("Ambil alih dan lanjutkan…"));
    const d = dialog("Lanjutkan pengiriman")!;
    expect(field("Jadikan saya pemilik webhook").checked).toBe(true);
    expect(field("Jadikan saya pemilik webhook").disabled).toBe(true);
    expect(d.textContent).toContain("Data proyek ini akan dikirim ke https://bot.contoh.id/hook");
    await click(button("Lanjutkan", d));
    expect(writes).toEqual([["POST", "/api/webhooks/w1/resume", { from: "cursor", take_over: true }]]);
  });

  test("a failing webhook whose owner lost access: the 409 turns the dialog into the take-over", async () => {
    list = [hook({ state: "failing", owner: { id: "u2", name: "Budi" }, pending: 2, last_error: "HTTP 500" })];
    await render();
    await click(button("Lanjutkan…"));
    const d = dialog("Lanjutkan pengiriman")!;
    expect(d.textContent).not.toContain("Jadikan saya pemilik webhook");
    const lost = "Pemilik webhook tidak lagi punya akses ke proyek ini. Ambil alih webhook untuk melanjutkan.";
    write = () => Promise.reject(new ApiError(409, "webhook_owner_lost", lost));
    await click(button("Lanjutkan", d));
    expect(d.textContent).toContain(lost);
    expect(field("Jadikan saya pemilik webhook").checked).toBe(true);
    write = async () => ({ webhook: hook() });
    await click(button("Lanjutkan", d));
    expect(writes.at(-1)).toEqual(["POST", "/api/webhooks/w1/resume", { from: "cursor", take_over: true }]);
  });
});

describe("detail", () => {
  test("no deliveries yet; a ping shows the snackbar and asks for the log again", async () => {
    await render();
    await openDetail();
    const d = dialog(DETAIL)!;
    expect(d.textContent).toContain("Belum ada pengiriman. Tekan Kirim ping untuk mencoba.");
    expect(d.textContent).not.toContain("Ping tidak memajukan antrean.");
    log = [{ id: "d1", delivery_id: "w1.ping.x", seq: null, event_type: "webhook.ping", attempt: 1, status: 200, error_kind: null, error: null, duration_ms: 12, at: new Date().toISOString() }];
    await click(button("Kirim ping"));
    expect(writes).toEqual([["POST", "/api/webhooks/w1/ping", undefined]]);
    expect(getSnackbar()?.text).toBe("Ping dikirim. Hasilnya muncul di Pengiriman terakhir.");
    expect(d.querySelector("tbody")!.textContent).toContain("Ping");
    expect(d.querySelector("tbody")!.textContent).toContain("200");
  });

  test("a busy project: the message stays and the button can be pressed again", async () => {
    await render();
    await openDetail();
    const busy = "Proyek sedang sibuk. Coba lagi sebentar.";
    write = () => Promise.reject(new ApiError(503, "project_busy", busy));
    await click(button("Jeda"));
    expect(dialog(DETAIL)!.querySelector('[role="alert"]')!.textContent).toBe(busy);
    write = async () => {
      list = [hook({ state: "paused", paused_reason: "admin" })];
      return { webhook: list[0] };
    };
    await click(button("Jeda"));
    expect(writes.map((w) => w[2])).toEqual([{ state: "paused" }, { state: "paused" }]);
    expect(button("Lanjutkan", dialog(DETAIL)!)).toBeTruthy();
    expect(dialog(DETAIL)!.textContent).toContain("Ping tidak memajukan antrean.");
  });

  test("Hapus: exact copy, one DELETE on a double click, both dialogs close, focus on the heading", async () => {
    await render();
    await openDetail();
    await click(button("Hapus"));
    const d = dialog("Hapus webhook ke bot.contoh.id?")!;
    expect(d.textContent).toContain("Event berikutnya tidak akan dikirim.");
    let answer = () => {};
    write = () => new Promise<void>((r) => (answer = r));
    const yes = button("Hapus", d)!;
    act(() => {
      yes.click();
      yes.click();
    });
    await settle();
    expect(writes).toEqual([["DELETE", "/api/webhooks/w1", undefined]]);
    list = [];
    await act(async () => answer());
    await settle();
    expect(dialogs()).toEqual([]);
    expect(document.activeElement?.textContent).toBe("Webhook");
  });

  test("a failed log: 'Riwayat pengiriman tidak bisa dimuat.'", async () => {
    await render();
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "x"));
    await openDetail();
    expect(dialog(DETAIL)!.textContent).toContain("Riwayat pengiriman tidak bisa dimuat.");
  });
});
