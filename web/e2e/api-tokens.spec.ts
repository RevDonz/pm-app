import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type APIRequestContext, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { formatDayMonth, todayWIB } from "../src/lib/wib";
import { ADMIN_STATE_FILE, collectCspViolations, createMember, createProject, expectNoPageOverflow, mailsTo, MAILPIT, ORIGIN, type E2EUser, type StorageState } from "./helpers";

// Personal API tokens (spec §5.8.5). Every test gets its own member: password checks are limited to 10 a
// minute per user, and the lists start empty. Token values come from the run's own api and are never logged.

const PHONE = { width: 390, height: 844 };
const TOKEN = /^pm_[A-Za-z0-9_-]{43}[A-Za-z0-9]{6}$/;
const uniq = () => Math.random().toString(36).slice(2, 8);

let adminState: StorageState;

const test = base.extend<{ member: E2EUser; ctx: BrowserContext; page: Page }>({
  member: async ({ browser }, provide) => {
    await provide(await createMember(browser, adminState, "Token"));
  },
  ctx: async ({ browser, member }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1440, height: 900 } });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    await provide(ctx);
    await ctx.close();
  },
  page: async ({ ctx }, provide) => {
    await provide(await ctx.newPage());
  },
});

// No trace: it would keep passwords, secrets and session cookies of the run in test-results/.
test.use({ trace: "off" });

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const section = (page: Page): Locator => page.getByRole("region", { name: "Token API" });
const form = (page: Page): Locator => page.getByRole("dialog", { name: "Buat token" });
const reveal = (page: Page): Locator => page.getByRole("dialog", { name: "Token dibuat" });

async function openForm(page: Page, name: string, password: string): Promise<Locator> {
  await section(page).getByRole("button", { name: "Buat token" }).click();
  const d = form(page);
  await d.getByLabel("Nama", { exact: true }).fill(name);
  await d.getByLabel("Password Anda").fill(password);
  return d;
}

/** Creates a token through the UI up to the dialog that shows it, and returns its value. */
async function createInUi(page: Page, name: string, password: string): Promise<string> {
  const d = await openForm(page, name, password);
  await d.getByRole("button", { name: "Buat token" }).click();
  await expect(reveal(page)).toBeVisible();
  const secret = (await reveal(page).locator("[data-secret]").innerText()).trim();
  expect(TOKEN.test(secret), "the shown token has the token format").toBe(true);
  return secret;
}

async function createViaApi(request: APIRequestContext, name: string, password: string): Promise<{ id: string; secret: string }> {
  const res = await request.post("/api/me/tokens", {
    headers: { Origin: ORIGIN },
    data: { name, scope: "read", project_ids: null, expires_in_days: 30, current_password: password },
  });
  expect(res.status()).toBe(201);
  const body = await res.json();
  return { id: body.token.id, secret: body.secret };
}

const withToken = async (request: APIRequestContext, secret: string) =>
  (await request.get(`${ORIGIN}/api/projects`, { headers: { Authorization: `Bearer ${secret}` } })).status();

test("create a read token, copy it, call /api/projects with it, revoke it, the call answers 401", async ({ page, member, request }) => {
  const violations = await collectCspViolations(page);
  const name = `Laporan ${uniq()}`;
  await page.goto("/settings?tab=token");
  await expect(section(page).getByText("Belum ada token.")).toBeVisible();
  const secret = await createInUi(page, name, member.password);

  const d = reveal(page);
  await expect(d.getByText("Salin token ini sekarang. Token tidak akan ditampilkan lagi.")).toBeVisible();
  await expect(d.locator("pre")).toHaveText(`curl -H "Authorization: Bearer pm_…" ${ORIGIN}/api/projects`);
  // Not yet copied: Esc and the overlay do not lose it.
  await page.mouse.click(5, 5);
  await expect(d).toBeVisible();
  await page.keyboard.press("Escape");
  const ask = page.getByRole("dialog", { name: "Tutup tanpa menyalin?" });
  await expect(ask).toContainText("Token ini tidak bisa ditampilkan lagi. Anda harus mencabutnya dan membuat token baru.");
  await ask.getByRole("button", { name: "Kembali" }).click();
  await d.getByRole("button", { name: "Salin" }).click();
  await expect(d.getByRole("status").filter({ hasText: "Token disalin." })).toBeVisible();
  expect((await page.evaluate(() => navigator.clipboard.readText())) === secret, "the clipboard holds the token").toBe(true);
  await d.getByRole("button", { name: "Selesai" }).click();
  await expect(d).toHaveCount(0);
  await expect(section(page).getByRole("heading", { name: "Token API" })).toBeFocused();

  // Nothing of it is left in the page, its address or its storage.
  const left = await page.evaluate(() => document.documentElement.outerHTML + location.href + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(left.includes(secret), "the token is gone from the page").toBe(false);

  const row = section(page).getByRole("row").filter({ hasText: name });
  await expect(row).toContainText("Baca saja");
  await expect(row).toContainText("Semua proyek");
  await expect(row).toContainText("Belum pernah");
  await expect(section(page).getByText("1 dari 20 token aktif")).toBeVisible();

  expect(await withToken(request, secret)).toBe(200);
  await row.getByRole("button", { name: `Cabut token "${name}"` }).click();
  const confirm = page.getByRole("dialog", { name: `Cabut token "${name}"?` });
  await expect(confirm).toContainText("Skrip yang memakainya langsung berhenti bekerja.");
  await confirm.getByRole("button", { name: "Cabut token" }).dblclick();
  await expect(confirm).toHaveCount(0);
  await expect(section(page).getByText("Belum ada token aktif.")).toBeVisible();
  expect(await withToken(request, secret)).toBe(401);
  expect(await violations()).toEqual([]);
});

test("wrong password shows 'Password salah.'", async ({ page, member }) => {
  await page.goto("/settings?tab=token");
  const d = await openForm(page, "Salah", "bukan-password");
  await d.getByRole("button", { name: "Buat token" }).click();
  await expect(d.getByText("Password salah.")).toBeVisible();
  await expect(d.getByLabel("Password Anda")).toBeFocused();
  await d.getByLabel("Password Anda").fill(member.password);
  await d.getByRole("button", { name: "Buat token" }).click();
  await expect(reveal(page)).toBeVisible();
});

test("a token for chosen projects: at least one, and their keys in the list", async ({ page, browser, member }) => {
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  const project = await createProject(admin.request, "T");
  await admin.close();
  await page.goto("/settings?tab=token");
  const d = await openForm(page, "Per proyek", member.password);
  await d.getByLabel("Pilih proyek…").check();
  await d.getByRole("button", { name: "Buat token" }).click();
  await expect(d.getByText("Pilih minimal satu proyek.")).toBeVisible();
  await d.getByRole("list", { name: "Proyek untuk token ini" }).getByRole("checkbox", { name: new RegExp(`^${project.key}`) }).check();
  await d.getByRole("button", { name: "Buat token" }).click();
  await reveal(page).getByRole("button", { name: "Salin" }).click();
  await page.keyboard.press("Escape");
  await expect(section(page).getByRole("row").filter({ hasText: "Per proyek" })).toContainText(project.key);
});

test("the new-token email reaches Mailpit", async ({ page, member }) => {
  const name = `Surat ${uniq()}`;
  await page.goto("/settings?tab=token");
  const secret = await createInUi(page, name, member.password);
  let id = "";
  await expect
    .poll(async () => (id = (await mailsTo(member.email)).find((m) => m.Subject.startsWith("Token API baru"))?.ID ?? ""), { timeout: 20_000 })
    .not.toBe("");
  const mail = await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json();
  expect(mail.Text + mail.HTML).toContain(name);
  expect(JSON.stringify(mail).includes(secret), "the mail never carries the token").toBe(false);
});

test("inactive group shows 'Dicabut {date}'", async ({ page, ctx, member }) => {
  const { id } = await createViaApi(ctx.request, "Skrip lama", member.password);
  expect((await ctx.request.delete(`/api/me/tokens/${id}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);
  await page.goto("/settings?tab=token");
  const row = section(page).getByRole("list", { name: "Tidak aktif (30 hari terakhir)" }).getByRole("listitem").filter({ hasText: "Skrip lama" });
  await expect(row).toContainText(`Dicabut ${formatDayMonth(todayWIB())}`);
  await expect(row.getByRole("button")).toHaveCount(0);
});

test("admin revokes a member's token from Pengaturan › Semua token with the exact dialog copy", async ({ browser, ctx, page, member, request }) => {
  const name = `Bot ${uniq()}`;
  const { secret } = await createViaApi(ctx.request, name, member.password);
  expect(await withToken(request, secret)).toBe(200);

  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
  try {
    const a = await admin.newPage();
    const violations = await collectCspViolations(a);
    await a.goto("/settings?tab=user");
    const tabs = a.getByRole("navigation", { name: "Bagian pengaturan" });
    await expect(tabs.getByRole("link", { name: "User" })).toHaveAttribute("aria-current", "page");
    await tabs.getByRole("link", { name: "Semua token" }).click();
    await expect(a).toHaveURL(/\/settings\?tab=semua-token$/);
    await expect(a.getByRole("navigation", { name: "Navigasi utama" }).getByRole("link", { name: "Pengaturan" })).toHaveAttribute("aria-current", "page");
    const row = a.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText(member.email);
    await row.getByRole("button", { name: `Cabut token "${name}" milik ${member.name}` }).click();
    const d = a.getByRole("dialog", { name: `Cabut token "${name}" milik ${member.name}?` });
    await expect(d).toContainText("Skrip yang memakainya langsung berhenti bekerja.");
    await d.getByRole("button", { name: "Batal" }).click();
    await expect(row.getByRole("button")).toBeFocused();
    await row.getByRole("button").click();
    await d.getByRole("button", { name: "Cabut token" }).click();
    await expect(row).toHaveCount(0);
    expect(await withToken(request, secret)).toBe(401);
    expect(await violations()).toEqual([]);
  } finally {
    await admin.close();
  }
  await page.goto("/settings?tab=token");
  await expect(section(page).getByText(`Dicabut admin ${formatDayMonth(todayWIB())}`)).toBeVisible();
  // A member has no such page.
  await page.goto("/settings?tab=semua-token");
  await expect(page.getByText("Anda tidak punya akses")).toBeVisible();
});

test("390px: tokens as cards, dialog as sheet, Salin 44px", async ({ page, ctx, member }) => {
  await createViaApi(ctx.request, "Kartu pertama dengan nama yang cukup panjang untuk dua baris", member.password);
  await page.setViewportSize(PHONE);
  await page.goto("/settings?tab=token");
  await expect(section(page).getByRole("table")).toHaveCount(0);
  const card = section(page).getByRole("list", { name: "Token aktif" }).getByRole("listitem");
  await expect(card).toContainText("Kedaluwarsa");
  expect((await card.getByRole("button", { name: /^Cabut token/ }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expectNoPageOverflow(page);

  await openForm(page, "Dari HP", member.password);
  const sheet = (await form(page).boundingBox())!;
  expect([sheet.x, sheet.y, sheet.width, sheet.height]).toEqual([0, 0, PHONE.width, PHONE.height]);
  await form(page).getByRole("button", { name: "Buat token" }).click();
  await expect(reveal(page)).toBeVisible();
  expect((await reveal(page).boundingBox())!.width).toBe(PHONE.width);
  expect((await reveal(page).getByRole("button", { name: "Salin" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expectNoPageOverflow(page);
});

for (const theme of ["light", "dark"] as const) {
  test(`axe: create dialog and secret view have no violations (${theme})`, async ({ page, ctx, member }) => {
    await ctx.addInitScript((t) => localStorage.setItem("pm-theme", t), theme);
    await page.emulateMedia({ colorScheme: theme });
    const check = async (what: string) => {
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      // Selectors only: the node's HTML would put the token in the report.
      expect(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(" ")) })), what).toEqual([]);
    };
    await page.goto("/settings?tab=token");
    await openForm(page, "Cek axe", "x");
    await form(page).getByLabel("Pilih proyek…").check();
    await form(page).getByRole("button", { name: "Buat token" }).click(); // with its error texts
    await check("create dialog");
    await form(page).getByLabel("Semua proyek yang bisa saya lihat").check();
    await form(page).getByLabel("Password Anda").fill(member.password);
    await form(page).getByRole("button", { name: "Buat token" }).click();
    await expect(reveal(page)).toBeVisible();
    await check("secret view");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Tutup tanpa menyalin?" })).toBeVisible();
    await check("close guard");
    await page.getByRole("button", { name: "Tutup", exact: true }).last().click();
    await expect(section(page).getByRole("row").filter({ hasText: "Cek axe" })).toBeVisible();
    await check("token table");
  });
}
