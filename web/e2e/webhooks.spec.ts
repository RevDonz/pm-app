import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, collectCspViolations, createItem, createMember, createProject, expectNoPageOverflow, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";
import { signatures, startReceiver } from "./webhookReceiver";

// Project webhooks (spec §5.9.8) against receivers on loopback only (webhookReceiver.ts). Secrets come from the
// run's own api and stay out of every assertion message.

const PHONE = { width: 390, height: 844 };
const H = { Origin: ORIGIN };
const SECRET = /^whsec_[A-Za-z0-9_-]{43}$/;
type Receiver = Awaited<ReturnType<typeof startReceiver>>;

let adminState: StorageState;

const test = base.extend<{ project: TestProject; ctx: BrowserContext; page: Page; receive: (script?: number[]) => Promise<Receiver> }>({
  ctx: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    await provide(ctx);
    await ctx.close();
  },
  page: async ({ ctx }, provide) => {
    await provide(await ctx.newPage());
  },
  project: async ({ ctx }, provide) => {
    await provide(await createProject(ctx.request, "W"));
  },
  receive: async ({}, provide) => {
    const open: Receiver[] = [];
    await provide(async (script) => {
      const r = await startReceiver(script);
      open.push(r);
      return r;
    });
    await Promise.all(open.map((r) => r.close()));
  },
});

// No trace: it would keep passwords, secrets and session cookies of the run in test-results/.
test.use({ trace: "off" });

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const section = (page: Page): Locator => page.getByRole("region", { name: "Webhook", exact: true });
const dialog = (page: Page, name: string | RegExp): Locator => page.getByRole("dialog", { name });
const detail = (page: Page): Locator => dialog(page, /^Webhook ke /);
const card = (page: Page): Locator => section(page).getByRole("list", { name: "Daftar webhook" }).getByRole("listitem").first();

async function openSettings(page: Page, project: TestProject): Promise<void> {
  await page.goto(`/p/${project.key}/settings`);
  await expect(section(page)).toBeVisible();
}

const openDetail = async (page: Page): Promise<Locator> => {
  await card(page).getByRole("button", { name: /^Detail webhook/ }).click();
  await expect(detail(page)).toBeVisible();
  return detail(page);
};

/** Reads the secret of the open reveal dialog, copies it with Salin and closes the dialog. */
async function takeSecret(page: Page, title: string): Promise<string> {
  const d = dialog(page, title);
  await expect(d).toBeVisible();
  const secret = (await d.locator("[data-secret]").innerText()).trim();
  expect(SECRET.test(secret), "the shown secret has the whsec_ format").toBe(true);
  await d.getByRole("button", { name: "Salin" }).click();
  await expect(d.getByText("Rahasia disalin.")).toBeVisible();
  await d.getByRole("button", { name: "Selesai" }).click();
  await expect(d).toHaveCount(0);
  return secret;
}

async function createHook(ctx: BrowserContext, projectId: string, url: string, eventTypes: string[] | null = ["item.created"]): Promise<{ id: string; secret: string }> {
  const post = () => ctx.request.post(`/api/projects/${projectId}/webhooks`, { headers: H, data: { url, event_types: eventTypes } });
  let res = await post();
  // The api allows 10 new webhooks a minute per user, and this file's admin makes more than that.
  if (res.status() === 429) {
    const wait = (Number(res.headers()["retry-after"] ?? 60) + 1) * 1000;
    test.setTimeout(test.info().timeout + wait);
    await new Promise((r) => setTimeout(r, wait));
    res = await post();
  }
  expect(res.status()).toBe(201);
  const body = await res.json();
  return { id: body.webhook.id, secret: body.secret };
}
const pause = async (ctx: BrowserContext, id: string) => expect((await ctx.request.patch(`/api/webhooks/${id}`, { headers: H, data: { state: "paused" } })).status()).toBe(200);

test("add a webhook to a local receiver; the secret is shown once", async ({ page, ctx, project, receive }) => {
  const violations = await collectCspViolations(page);
  const receiver = await receive();
  await openSettings(page, project);
  await expect(section(page).getByText("Belum ada webhook.")).toBeVisible();
  await section(page).getByRole("button", { name: "Tambah webhook" }).click();
  const form = dialog(page, "Tambah webhook");
  await form.getByLabel("URL").fill("ftp://contoh.id");
  await form.getByRole("button", { name: "Simpan" }).click();
  await expect(form.getByText("URL harus diawali https://.")).toBeVisible();
  await form.getByLabel("URL").fill(receiver.url);
  await form.getByLabel("Keterangan (opsional)").fill("Bot chat tim");
  await form.getByRole("button", { name: "Simpan" }).click();

  const reveal = dialog(page, "Webhook ditambahkan");
  await expect(reveal.getByText("Rahasia penanda tangan. Salin sekarang; tidak akan ditampilkan lagi.")).toBeVisible();
  await page.mouse.click(5, 5);
  await page.keyboard.press("Escape");
  await dialog(page, "Tutup tanpa menyalin?").getByRole("button", { name: "Kembali" }).click();
  const secret = await takeSecret(page, "Webhook ditambahkan");
  await expect(section(page).getByRole("heading", { name: "Webhook" })).toBeFocused();

  const left = await page.evaluate(() => document.documentElement.outerHTML + location.href + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(left.includes(secret), "the secret is gone from the page").toBe(false);
  const again = await (await ctx.request.get(`/api/projects/${project.id}/webhooks`)).text();
  expect(again.includes(secret), "the list never carries the secret").toBe(false);

  await expect(card(page)).toContainText(receiver.url);
  await expect(card(page)).toContainText("Bot chat tim");
  await expect(card(page)).toContainText("Aktif");
  await expect(card(page)).toContainText("Belum pernah terkirim");
  await createItem(ctx.request, project.id, "Kirim ini");
  await expect.poll(() => receiver.requests().length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(signatures(receiver.requests()[0], secret)).toEqual({ valid: 1, total: 1 });
  expect(await violations()).toEqual([]);
});

test("receiver answers 500 then 200: the list shows 'Mencoba ulang', then deliveries list 500 and 200, and the receiver's two requests share X-PM-Delivery with a valid signature", async ({ page, ctx, project, receive }) => {
  test.setTimeout(60_000);
  const receiver = await receive([500]);
  const { secret } = await createHook(ctx, project.id, receiver.url);
  await openSettings(page, project); // before the event: the page is compiled when the 8–12 s of the retry start
  await createItem(ctx.request, project.id, "Dicoba dua kali");
  await expect.poll(() => receiver.requests().length, { timeout: 10_000 }).toBe(1);
  await openSettings(page, project);
  await expect(card(page)).toContainText("Mencoba ulang");
  await expect(card(page)).toContainText(/Percobaan ke-1 gagal \(HTTP 500\)\. Dicoba lagi \d\d\.\d\d\./);

  await expect.poll(() => receiver.requests().length, { timeout: 20_000 }).toBe(2);
  await openSettings(page, project);
  const d = await openDetail(page);
  const rows = d.getByRole("table", { name: "Pengiriman terakhir" }).locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("200");
  await expect(rows.nth(1)).toContainText("500");
  await expect(rows.nth(1)).toContainText("item.created");
  await expect(d.getByText("Aktif", { exact: true })).toBeVisible();

  const [first, second] = receiver.requests();
  expect(second.headers["x-pm-delivery"]).toBe(first.headers["x-pm-delivery"]);
  expect(second.body).toBe(first.body);
  for (const r of [first, second]) expect(signatures(r, secret)).toEqual({ valid: 1, total: 1 });
});

test("Kirim ping on a paused webhook shows the snackbar and a Ping row", async ({ page, ctx, project, receive }) => {
  const receiver = await receive();
  const { id } = await createHook(ctx, project.id, receiver.url);
  await openSettings(page, project);
  const d = await openDetail(page);
  await expect(d.getByText("Belum ada pengiriman. Tekan Kirim ping untuk mencoba.")).toBeVisible();
  await d.getByRole("button", { name: "Jeda" }).click();
  await expect(d.getByText("Dijeda", { exact: true })).toBeVisible();
  await expect(d.getByText("Ping tidak memajukan antrean.")).toBeVisible();
  await d.getByRole("button", { name: "Kirim ping" }).click();
  await expect(d.getByRole("status").filter({ hasText: "Ping dikirim. Hasilnya muncul di Pengiriman terakhir." })).toBeVisible();
  const row = d.getByRole("table", { name: "Pengiriman terakhir" }).locator("tbody tr").first();
  await expect(row).toContainText("Ping", { timeout: 10_000 });
  await expect(row).toContainText("200");
  expect(receiver.requests()[0].headers["x-pm-event"]).toBe("webhook.ping");
  const state = (await (await ctx.request.get(`/api/projects/${project.id}/webhooks`)).json()).webhooks.find((w: { id: string }) => w.id === id).state;
  expect(state).toBe("paused");
});

test("Lanjutkan → 'mulai dari sekarang' shows the gap banner", async ({ page, ctx, project, receive }) => {
  const receiver = await receive();
  const { id } = await createHook(ctx, project.id, receiver.url);
  await pause(ctx, id);
  await createItem(ctx.request, project.id, "Terlewat satu");
  await createItem(ctx.request, project.id, "Terlewat dua");
  await openSettings(page, project);
  await expect(card(page)).toContainText("Antrean 2 event");
  const d = await openDetail(page);
  await d.getByRole("button", { name: "Lanjutkan" }).click();
  const resume = dialog(page, "Lanjutkan pengiriman");
  await expect(resume.getByLabel("Kirim 2 event yang tertunda")).toBeChecked();
  await resume.getByLabel("Lewati event yang tertunda dan mulai dari sekarang").check();
  await resume.getByRole("button", { name: "Lanjutkan" }).click();
  await expect(resume).toHaveCount(0);
  const gap = /Event #\d+–#\d+ tidak terkirim \(dilewati oleh admin\)\. Penerima sebaiknya menyinkronkan ulang lewat API\./;
  await expect(d.getByText(gap)).toBeVisible();
  // The button is Jeda now; the keyboard is still on it.
  await expect(d.getByRole("button", { name: "Jeda" })).toBeFocused();

  // Closed on this device, in the list too, and still closed after a reload.
  await d.getByRole("button", { name: "Tutup pemberitahuan event yang tidak terkirim" }).click();
  await expect(d.getByText(gap)).toHaveCount(0);
  await openSettings(page, project);
  await expect(card(page)).toContainText("Aktif");
  await expect(page.getByText(gap)).toHaveCount(0);

  // The next event goes out after webhook.gap.
  await createItem(ctx.request, project.id, "Terkirim lagi");
  await expect.poll(() => receiver.requests().map((r) => r.headers["x-pm-event"]), { timeout: 10_000 }).toEqual(["webhook.gap", "item.created"]);
});

test("rotate secret with 'Rahasia bocor' checked", async ({ page, ctx, project, receive }) => {
  const receiver = await receive();
  const { secret: old } = await createHook(ctx, project.id, receiver.url);
  await openSettings(page, project);
  const d = await openDetail(page);
  await d.getByRole("button", { name: "Putar ulang rahasia" }).click();
  const ask = dialog(page, "Putar ulang rahasia webhook?");
  await expect(ask).toContainText("Rahasia lama tetap berlaku 24 jam supaya Anda sempat memperbarui penerima.");
  await ask.getByLabel("Rahasia bocor: hentikan rahasia lama sekarang").check();
  await ask.getByRole("button", { name: "Putar ulang" }).click();
  await expect(dialog(page, "Rahasia baru").getByText("Rahasia lama sudah tidak berlaku.")).toBeVisible();
  const secret = await takeSecret(page, "Rahasia baru");
  await expect(d.getByRole("button", { name: "Putar ulang rahasia" })).toBeFocused();
  await d.getByRole("button", { name: "Kirim ping" }).click();
  await expect.poll(() => receiver.requests().length, { timeout: 10_000 }).toBe(1);
  expect(signatures(receiver.requests()[0], secret)).toEqual({ valid: 1, total: 1 });
  expect(signatures(receiver.requests()[0], old).valid).toBe(0);
});

test("a new URL offers 'putar rahasia sekarang', and focus stays in the dialogs", async ({ page, ctx, project, receive }) => {
  const [first, second] = [await receive(), await receive()];
  await createHook(ctx, project.id, first.url);
  await openSettings(page, project);
  const d = await openDetail(page);
  await d.getByRole("button", { name: "Ubah" }).click();
  await dialog(page, "Ubah webhook").getByLabel("URL").fill(second.url);
  await dialog(page, "Ubah webhook").getByRole("button", { name: "Simpan" }).click();
  const ask = dialog(page, "Putar ulang rahasia webhook?");
  await expect(ask).toContainText("sebaiknya putar rahasia sekarang");
  await expect(ask.getByLabel("Rahasia bocor: hentikan rahasia lama sekarang")).toBeChecked();
  await expect.poll(() => ask.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await ask.getByRole("button", { name: "Batal" }).click();
  await expect(d.getByRole("button", { name: "Ubah" })).toBeFocused();
  await expect(d).toContainText(second.url);
});

test("Hapus: the exact copy, and the list is empty again", async ({ page, ctx, project, receive }) => {
  const receiver = await receive();
  await createHook(ctx, project.id, receiver.url);
  await openSettings(page, project);
  const d = await openDetail(page);
  await d.getByRole("button", { name: "Hapus" }).click();
  const ask = dialog(page, `Hapus webhook ke ${new URL(receiver.url).host}?`);
  await expect(ask).toContainText("Event berikutnya tidak akan dikirim.");
  await ask.getByRole("button", { name: "Hapus" }).dblclick();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(section(page).getByText("Belum ada webhook.")).toBeVisible();
  await expect(section(page).getByRole("heading", { name: "Webhook" })).toBeFocused();
});

async function setRole(admin: BrowserContext, user: E2EUser, role: "admin" | "member"): Promise<string> {
  const users: { id: string; email: string }[] = await (await admin.request.get("/api/users")).json();
  const id = users.find((u) => u.email === user.email)!.id;
  const res = await admin.request.patch(`/api/users/${id}`, { headers: H, data: { role } });
  expect(res.status(), await res.text()).toBeLessThan(300);
  return id;
}

test("the owner lost access: the paused webhook's 409 and the owner banner both lead to the take-over", async ({ page, ctx, browser, receive }) => {
  test.setTimeout(60_000);
  const receiver = await receive();
  const other = await createMember(browser, adminState, "Pemilik");
  const otherId = await setRole(ctx, other, "admin");
  try {
    const key = `WP${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const res = await ctx.request.post("/api/projects", { headers: H, data: { name: `Privat ${key}`, key, emoji: "🔒", is_private: true } });
    expect(res.status()).toBe(201);
    const project: TestProject = { id: (await res.json()).id, key, name: `Privat ${key}` };
    expect((await ctx.request.post(`/api/projects/${project.id}/members`, { headers: H, data: { user_id: otherId } })).status()).toBeLessThan(300);
    const theirs = await browser.newContext({ baseURL: ORIGIN, storageState: other.state });
    const paused = await createHook(theirs, project.id, `${receiver.url}/dijeda`);
    await pause(theirs, paused.id);
    await theirs.close();
    expect((await ctx.request.delete(`/api/projects/${project.id}/members/${otherId}`, { headers: H })).status()).toBeLessThan(300);

    await openSettings(page, project);
    await openDetail(page);
    await detail(page).getByRole("button", { name: "Lanjutkan" }).click();
    const resume = dialog(page, "Lanjutkan pengiriman");
    await resume.getByRole("button", { name: "Lanjutkan" }).click();
    await expect(resume.getByRole("alert")).toContainText("Pemilik webhook tidak lagi punya akses ke proyek ini.");
    await expect(resume.getByLabel("Jadikan saya pemilik webhook")).toBeChecked();
    await expect(resume.getByLabel("Jadikan saya pemilik webhook")).toBeDisabled();
    await expect(resume).toContainText(`${receiver.url}/dijeda`);
    await resume.getByRole("button", { name: "Lanjutkan" }).click();
    await expect(resume).toHaveCount(0);
    await expect(detail(page)).toContainText("Admin E2E");
    await expect(detail(page).getByText("Aktif", { exact: true })).toBeVisible();
  } finally {
    await setRole(ctx, other, "member");
  }
});

test("a member does not see the Webhook section", async ({ browser, project }) => {
  const member = await createMember(browser, adminState, "Anggota");
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1440, height: 900 } });
  try {
    const page = await ctx.newPage();
    const asked: string[] = [];
    page.on("request", (r) => void (r.url().includes("/webhooks") && asked.push(r.url())));
    await page.goto(`/p/${project.key}/settings`);
    await expect(page.getByRole("heading", { name: "Label", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Arsip otomatis" })).toBeVisible();
    await expect(section(page)).toHaveCount(0);
    expect(asked).toEqual([]);
  } finally {
    await ctx.close();
  }
});

test("390px: cards and full-screen sheets", async ({ page, ctx, project, receive }) => {
  const receiver = await receive();
  await createHook(ctx, project.id, receiver.url);
  await page.setViewportSize(PHONE);
  await openSettings(page, project);
  await expect(card(page)).toBeVisible();
  await expectNoPageOverflow(page);
  const full = async (d: Locator) => {
    const b = (await d.boundingBox())!;
    expect([b.x, b.y, b.width, b.height]).toEqual([0, 0, PHONE.width, PHONE.height]);
  };
  const d = await openDetail(page);
  await full(d);
  await d.getByRole("button", { name: "Kirim ping" }).click();
  const list = d.getByRole("list", { name: "Pengiriman terakhir" });
  await expect(list.getByRole("listitem").first()).toContainText("Ping", { timeout: 10_000 });
  await expect(d.getByRole("table")).toHaveCount(0);
  for (const b of await d.getByRole("button").all()) expect((await b.boundingBox())!.height, (await b.textContent()) ?? "").toBeGreaterThanOrEqual(44);
  await d.getByRole("button", { name: "Ubah" }).click();
  await full(dialog(page, "Ubah webhook"));
  await dialog(page, "Ubah webhook").getByLabel("Pilih event…").check();
  await expectNoPageOverflow(page);
});

async function axe(page: Page, what: string): Promise<void> {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  // Selectors only: the node's HTML could put a secret in the report.
  expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(" ")) })), what).toEqual([]);
}

async function themed(browser: Browser, theme: "light" | "dark"): Promise<BrowserContext> {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await ctx.addInitScript((t) => localStorage.setItem("pm-theme", t), theme);
  return ctx;
}

for (const theme of ["light", "dark"] as const) {
  test(`axe: webhook list, form, detail and dialogs (${theme})`, async ({ browser, project, receive }) => {
    test.setTimeout(60_000);
    const receiver = await receive([500]);
    const ctx = await themed(browser, theme);
    try {
      const page = await ctx.newPage();
      const { id } = await createHook(ctx, project.id, receiver.url);
      await pause(ctx, id);
      await createItem(ctx.request, project.id, "Tertunda");
      expect((await ctx.request.post(`/api/webhooks/${id}/resume`, { headers: H, data: { from: "now" } })).status()).toBe(200);
      await pause(ctx, id);
      await createItem(ctx.request, project.id, "Tertunda lagi");
      await openSettings(page, project);
      await axe(page, "list with a gap banner");
      const d = await openDetail(page);
      await d.getByRole("button", { name: "Kirim ping" }).click();
      await expect(d.getByRole("table", { name: "Pengiriman terakhir" })).toContainText("Ping", { timeout: 10_000 });
      await axe(page, "detail");
      await d.getByRole("button", { name: "Lanjutkan" }).click();
      await axe(page, "resume");
      await page.keyboard.press("Escape");
      await d.getByRole("button", { name: "Ubah" }).click();
      await dialog(page, "Ubah webhook").getByLabel("Semua event").check();
      await dialog(page, "Ubah webhook").getByLabel("Pilih event…").check(); // starts with none
      await dialog(page, "Ubah webhook").getByRole("button", { name: "Simpan" }).click();
      await expect(dialog(page, "Ubah webhook").getByText("Pilih minimal satu event.")).toBeVisible();
      await axe(page, "form with an error");
      await page.keyboard.press("Escape");
      await d.getByRole("button", { name: "Putar ulang rahasia" }).click();
      await axe(page, "rotate");
      await dialog(page, "Putar ulang rahasia webhook?").getByRole("button", { name: "Putar ulang" }).click();
      await expect(dialog(page, "Rahasia baru").getByText("Rahasia lama tetap berlaku sampai")).toBeVisible();
      await axe(page, "new secret");
    } finally {
      await ctx.close();
    }
  });
}
