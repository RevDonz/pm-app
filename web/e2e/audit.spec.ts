import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, ORIGIN, type E2EUser, type StorageState } from "./helpers";

// Pengaturan > Audit (admins only): who did what, and which emails went out. The run's admin does a few
// things through the API; the screen must show them, in Indonesian, with a link to the task. A member
// must not reach it; the CSV must be safe to open in a spreadsheet; the screen must fit a phone.

const PHONE = { width: 390, height: 844 };
const uniq = () => Math.random().toString(36).slice(2, 8);

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ admin: Page }>({
  admin: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1280, height: 800 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Audit");
});

const tabs = (page: Page) => page.getByRole("navigation", { name: "Bagian pengaturan" });

test("only admins see the Audit tab, and a member who opens its address is refused", async ({ browser, admin }) => {
  await admin.goto("/settings");
  await expect(tabs(admin).getByRole("link", { name: "Audit" })).toBeVisible();

  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state });
  const page = await ctx.newPage();
  await page.goto("/settings");
  await expect(tabs(page).getByRole("link", { name: "Audit" })).toHaveCount(0);
  await page.goto("/settings?tab=audit");
  await expect(page.getByText("Anda tidak punya akses", { exact: true })).toBeVisible();
  // The api says no too, to a session and with no cache.
  for (const p of ["events", "emails", "events.csv", "emails.csv"]) {
    const res = await ctx.request.get(`/api/admin/audit/${p}`);
    expect(res.status(), p).toBe(403);
    expect(res.headers()["cache-control"]).toBe("no-store");
  }
  const anon = await browser.newContext({ baseURL: ORIGIN });
  expect((await anon.request.get("/api/admin/audit/events")).status()).toBe(401);
  await anon.close();
  await ctx.close();
});

test("what an admin does shows up: a project, a task and a stakeholder, with their links", async ({ admin }) => {
  const name = `Pemohon ${uniq()}`;
  const project = await createProject(admin.request, "AU");
  const item = await createItem(admin.request, project.id, `Laporan ${uniq()}`);
  const res = await admin.request.post("/api/stakeholders", { headers: { Origin: ORIGIN }, data: { name, email: `${uniq()}@kantor.id` } });
  expect(res.status()).toBe(201);

  await admin.goto("/settings?tab=audit");
  await expect(admin.getByRole("heading", { name: "Audit", level: 2 })).toBeVisible();
  const table = admin.getByRole("table", { name: "Aktivitas" });
  await expect(table.getByRole("row", { name: new RegExp(`Stakeholder ditambah.*${name}`) })).toBeVisible();
  await expect(table.getByRole("row", { name: new RegExp(`Proyek dibuat.*${project.name}`) })).toBeVisible();
  // A task's own history is in the same list, and its target opens the task.
  const taskRow = table.getByRole("row", { name: /Task dibuat/ }).filter({ hasText: item.title }).first();
  await expect(taskRow).toBeVisible();
  await taskRow.getByRole("link").click();
  await expect(admin).toHaveURL(new RegExp(`/p/${project.key}\\?item=`));
});

test("filters: a group, a text and a date range narrow the list, and Atur ulang clears them", async ({ admin }) => {
  const project = await createProject(admin.request, "AF");
  await admin.goto("/settings?tab=audit");
  const table = admin.getByRole("table", { name: "Aktivitas" });
  await expect(table.getByRole("row", { name: new RegExp(`Proyek dibuat.*${project.name}`) })).toBeVisible();

  await admin.getByLabel("Jenis aksi").selectOption("auth");
  await admin.getByRole("button", { name: "Terapkan" }).click();
  await expect(table.getByRole("row", { name: new RegExp(project.name) })).toHaveCount(0);
  await expect(table.getByRole("row", { name: /Masuk/ }).first()).toBeVisible();

  await admin.getByRole("button", { name: "Atur ulang" }).click();
  await admin.getByRole("searchbox", { name: "Cari", exact: true }).fill(project.name);
  await admin.getByRole("button", { name: "Terapkan" }).click();
  await expect(table.getByRole("row", { name: new RegExp(project.name) }).first()).toBeVisible();

  await admin.getByLabel("Sampai tanggal").fill("2020-01-01");
  await admin.getByRole("button", { name: "Terapkan" }).click();
  await expect(admin.getByText("Tidak ada aktivitas yang cocok.")).toBeVisible();
});

test("a failed sign-in is logged with the email tried and never the password", async ({ browser, admin }) => {
  const wrong = `salah-${uniq()}-Rahasia`;
  const anon = await browser.newContext({ baseURL: ORIGIN });
  const res = await anon.request.post("/api/auth/login", { headers: { Origin: ORIGIN }, data: { email: member.email, password: wrong } });
  expect(res.status()).toBe(401);
  await anon.close();

  await admin.goto("/settings?tab=audit");
  await admin.getByLabel("Jenis aksi").selectOption("auth");
  await admin.getByRole("searchbox", { name: "Cari", exact: true }).fill(member.email);
  await admin.getByRole("button", { name: "Terapkan" }).click();
  const row = admin.getByRole("table", { name: "Aktivitas" }).getByRole("row", { name: /Gagal masuk/ }).first();
  await expect(row).toBeVisible();
  await expect(admin.locator("body")).not.toContainText(wrong);
});

test("Email keluar: shows the invite that went out, its status, and never a body or a link", async ({ admin }) => {
  await admin.goto("/settings?tab=audit");
  await admin.getByRole("link", { name: "Email keluar" }).click();
  await expect(admin).toHaveURL(/view=email/);
  const table = admin.getByRole("table", { name: "Email keluar" });
  await expect(table.getByRole("row", { name: new RegExp(member.email.replace(".", "\\.")) }).first()).toBeVisible();
  await expect(table.getByRole("row").nth(1)).toContainText(/Terkirim|Antre|Gagal/);
  const text = await admin.locator("body").innerText();
  expect(text).not.toMatch(/\/(invite|reset-password|r)\/[A-Za-z0-9_-]{20,}/);
  // The api never sends a body column.
  const body = await (await admin.request.get("/api/admin/audit/emails?limit=100")).text();
  expect(body).not.toMatch(/"html"|"text"|dedupe/);
  expect(body).not.toMatch(/\/(invite|reset-password|r)\/[A-Za-z0-9_-]{20,}/);
});

test("CSV: a download in UTF-8 with a byte order mark, no cell that starts like a formula", async ({ admin }) => {
  const name = `=HYPERLINK("http://x","klik") ${uniq()}`;
  const res = await admin.request.post("/api/stakeholders", { headers: { Origin: ORIGIN }, data: { name, email: `${uniq()}@kantor.id` } });
  expect(res.status()).toBe(201);
  await admin.goto("/settings?tab=audit");
  const [download] = await Promise.all([admin.waitForEvent("download"), admin.getByRole("link", { name: "Unduh CSV" }).click()]);
  expect(download.suggestedFilename()).toMatch(/^audit-aktivitas-.*\.csv$/);
  const path = await download.path();
  const raw = readFileSync(path);
  expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const text = raw.toString("utf8");
  expect(text).toContain("Waktu (WIB)");
  expect(text).toContain("Stakeholder ditambah");
  expect(text).not.toMatch(/(^|,|\n)"?=HYPERLINK/); // neutralised with a leading apostrophe
  expect(text).toContain("'=HYPERLINK");
  // Each reading of the log is itself logged.
  await admin.reload();
  await expect(admin.getByRole("table", { name: "Aktivitas" }).getByRole("row", { name: /Log audit diekspor/ }).first()).toBeVisible();
});

test.describe("a phone", () => {
  test.use({ viewport: PHONE });
  test("shows cards, not a table, and nothing overflows", async ({ browser }) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    await page.goto("/settings?tab=audit");
    await expect(page.getByRole("list", { name: "Aktivitas" }).getByRole("listitem").first()).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
    await expectNoPageOverflow(page);
    await page.getByRole("link", { name: "Email keluar" }).click();
    await expect(page.getByRole("list", { name: "Email keluar" }).getByRole("listitem").first()).toBeVisible();
    await expectNoPageOverflow(page);
    await ctx.close();
  });
});
