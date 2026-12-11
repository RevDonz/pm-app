import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  createMember,
  createProject,
  live,
  moveViaApi,
  ORIGIN,
  snapshot,
  statusNamed,
  WIDE,
  type ApiItem,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// Relations in the item panel (spec §5.2), the task picker and the lookup
// cache (§5.10, F10). The admin's cookies come from global-setup; one member
// is invited for the realtime and visibility checks.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "RL"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Rahma");
});

const panel = (p: Page) => p.getByRole("dialog").first();
const relSection = (p: Page) => panel(p).locator('[data-panel-section="Relasi"]');
/** The rows of one group ("Memblokir", "Diblokir oleh", …). */
const groupRows = (p: Page, label: string) => relSection(p).getByRole("list", { name: label, exact: true }).getByRole("listitem");
const addPopover = (p: Page) => p.getByRole("dialog", { name: "Tambah relasi" });

async function seed(request: APIRequestContext, project: TestProject, title: string, extra: Record<string, unknown> = {}): Promise<ApiItem> {
  const snap = await snapshot(request, project.id);
  const res = await request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title, status_id: statusNamed(snap, "To Do").id, ...extra },
  });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function relate(request: APIRequestContext, from: ApiItem, kind: string, to: ApiItem) {
  const res = await request.post(`/api/items/${from.id}/relations`, { headers: { Origin: ORIGIN }, data: { kind, item_id: to.id } });
  expect(res.status(), await res.text()).toBe(201);
}

async function archive(request: APIRequestContext, project: TestProject, it: ApiItem) {
  await moveViaApi(request, it.id, statusNamed(await snapshot(request, project.id), "Done").id);
  const res = await request.post(`/api/items/${it.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(res.status(), await res.text()).toBeLessThan(300);
}

async function openItem(p: Page, project: TestProject, key: string) {
  await p.goto(`/p/${project.key}?item=${key}`);
  await expect(panel(p).getByRole("textbox", { name: "Judul" })).toBeVisible();
  await live(p);
}

/** + Tambah relasi › kind › picker: type, then pick the option of `key`. */
async function addRelation(p: Page, kind: string, query: string, key: string) {
  await relSection(p).getByRole("button", { name: "Tambah relasi" }).click();
  const pop = addPopover(p);
  await expect(pop).toBeVisible();
  // The kinds are radio chips (the input is visually hidden inside its label).
  await pop.getByText(kind, { exact: true }).click();
  await expect(pop.getByRole("radio", { name: kind, exact: true })).toBeChecked();
  const box = pop.getByRole("combobox", { name: "Cari task" });
  await box.fill(query);
  await pop.locator(`[data-task-option="${key}"]`).click();
}

test("add and remove relations; the other browser follows within 1 s", async ({ browser, a, project }) => {
  const kasir = await seed(a.request, project, "Kasir offline");
  const struk = await seed(a.request, project, "Cetak struk");
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    await openItem(b, project, struk.key);
    await openItem(a, project, kasir.key);
    // Nothing yet: the section is one row.
    await expect(relSection(a).getByRole("button", { name: "Tambah relasi" })).toBeVisible();
    await expect(relSection(b).getByRole("button", { name: "Tambah relasi" })).toBeVisible();

    // Kasir offline blocks Cetak struk, picked by title.
    const posted = a.waitForResponse((r) => r.url().endsWith(`/api/items/${kasir.id}/relations`) && r.request().method() === "POST");
    await addRelation(a, "Memblokir", "struk", struk.key);
    expect((await posted).status()).toBe(201);
    const sentAt = Date.now();
    // The other browser first (A's own checks must not eat its budget): the blocked task's panel lists it
    // under "Diblokir oleh" and shows Diblokir, within 1 s of the answer.
    await expect(groupRows(b, "Diblokir oleh")).toHaveCount(1, { timeout: 1000 });
    expect(Date.now() - sentAt).toBeLessThan(1000);
    await expect(groupRows(b, "Diblokir oleh").first()).toContainText(kasir.key);
    await expect(panel(b).locator('[data-meta="blocked"]')).toHaveText("Diblokir");

    await expect(addPopover(a)).toBeHidden();
    await expect(groupRows(a, "Memblokir")).toHaveCount(1);
    await expect(groupRows(a, "Memblokir").first()).toContainText(struk.key);
    await expect(groupRows(a, "Memblokir").first()).toContainText("Cetak struk");
    await expect(groupRows(a, "Memblokir").first()).toContainText("To Do");
    await expect(panel(a).getByRole("button", { name: /^Relasi · 1$/ })).toBeVisible();

    // The reverse is refused (a direct cycle), with the api's words, in the popover.
    await openItem(a, project, struk.key);
    await addRelation(a, "Memblokir", kasir.key, kasir.key);
    await expect(addPopover(a).getByRole("alert")).toHaveText("Dua task tidak bisa saling memblokir.");
    await a.keyboard.press("Escape");
    await expect(addPopover(a)).toBeHidden();
    await expect(panel(a)).toBeVisible();

    // Terkait, picked by the bare number; it shows on both sides.
    await addRelation(a, "Terkait", String(kasir.key.split("-")[1]), kasir.key);
    await expect(groupRows(a, "Terkait")).toHaveCount(1);
    await expect(panel(a).getByRole("button", { name: /^Relasi · 2$/ })).toBeVisible();

    // Remove "Diblokir oleh": gone here and in the other browser within 1 s.
    const row = groupRows(a, "Diblokir oleh").first();
    const removeBtn = row.getByRole("button", { name: "Hapus relasi" });
    await expect(removeBtn).toHaveAccessibleDescription(`Diblokir oleh: ${kasir.key}`);
    const deleted = a.waitForResponse((r) => /\/api\/relations\/[^/]+$/.test(r.url()) && r.request().method() === "DELETE");
    await removeBtn.click();
    expect((await deleted).status()).toBe(204);
    const removedAt = Date.now();
    await expect(relSection(b).getByRole("list", { name: "Diblokir oleh", exact: true })).toHaveCount(0, { timeout: 1000 });
    expect(Date.now() - removedAt).toBeLessThan(1000);
    await expect(relSection(a).getByRole("list", { name: "Diblokir oleh", exact: true })).toHaveCount(0);
    await expect(groupRows(b, "Terkait")).toHaveCount(1);
    await expect(panel(b).locator('[data-meta="blocked"]')).toHaveCount(0);
  } finally {
    await bctx.close();
  }
});

test("the Diblokir chip appears and goes when the blocker is Done", async ({ a, project }) => {
  const vendor = await seed(a.request, project, "Kontrak vendor");
  const mesin = await seed(a.request, project, "Pasang mesin EDC");
  await openItem(a, project, mesin.key);
  const card = a.locator(`[data-item-id="${mesin.id}"]`);
  await expect(card.locator('[data-meta="blocked"]')).toHaveCount(0);

  await addRelation(a, "Diblokir oleh", "vendor", vendor.key);
  await expect(groupRows(a, "Diblokir oleh")).toHaveCount(1);
  await expect(panel(a).locator('[data-meta="blocked"]')).toHaveText("Diblokir");
  await expect(card.locator('[data-meta="blocked"]')).toHaveText("Diblokir");

  await moveViaApi(a.request, vendor.id, statusNamed(await snapshot(a.request, project.id), "Done").id);
  await expect(panel(a).locator('[data-meta="blocked"]')).toHaveCount(0);
  await expect(card.locator('[data-meta="blocked"]')).toHaveCount(0);
  // The relation itself stays, with the blocker's new status.
  await expect(groupRows(a, "Diblokir oleh").first()).toContainText("Done");
});

test("an archived task link opens the panel from lookup", async ({ a, project }) => {
  const laporan = await seed(a.request, project, "Laporan harian");
  const lama = await seed(a.request, project, "Format laporan lama");
  const arsip2 = await seed(a.request, project, "Template struk 2025");
  await relate(a.request, laporan, "relates_to", lama);
  await archive(a.request, project, lama);
  await archive(a.request, project, arsip2);
  // A request from Intake marked as a duplicate of Laporan harian (declined on the way).
  const req = await a.request.post(`/api/projects/${project.id}/items`, { headers: { Origin: ORIGIN }, data: { title: "Minta laporan harian", intake: true } });
  expect(req.status(), await req.text()).toBe(201);
  const intake: ApiItem = await req.json();
  const dup = await a.request.post(`/api/items/${intake.id}/intake/duplicate`, { headers: { Origin: ORIGIN }, data: { item_id: laporan.id } });
  expect(dup.status(), await dup.text()).toBeLessThan(300);

  await openItem(a, project, laporan.key);
  const terkait = groupRows(a, "Terkait");
  await expect(terkait).toHaveCount(1);
  await expect(terkait.first()).toContainText(lama.key);
  await expect(terkait.first()).toContainText("Format laporan lama");
  await expect(terkait.first()).toContainText("(arsip)");
  const dupRow = groupRows(a, "Punya duplikat").first();
  await expect(dupRow).toContainText(intake.key);
  await expect(dupRow.getByText("Ditolak di Intake", { exact: true })).toBeVisible();
  await expect(dupRow.getByRole("button", { name: "Hapus relasi" })).toHaveAccessibleDescription(`Punya duplikat: ${intake.key} (ditolak di Intake)`);

  // The picker finds archived tasks too, labelled "arsip".
  await relSection(a).getByRole("button", { name: "Tambah relasi" }).click();
  await addPopover(a).getByRole("combobox", { name: "Cari task" }).fill("Template struk");
  const option = addPopover(a).locator(`[data-task-option="${arsip2.key}"]`);
  await expect(option).toContainText("Arsip");
  await option.click();
  await expect(groupRows(a, "Terkait")).toHaveCount(2);
  // The board never gets the archived tasks (lookup results stay out of the store).
  await expect(a.locator(`[data-item-id="${lama.id}"]`)).toHaveCount(0);

  // The archived task's link opens its panel through the lookup (the panel always asks afresh, even with the row's
  // copy in the cache); Back returns.
  const lookedUp = a.waitForResponse((r) => r.url().includes(`/api/items/lookup?key=${lama.key}`));
  await terkait.filter({ hasText: lama.key }).getByRole("link", { name: "Format laporan lama" }).click();
  expect((await lookedUp).status()).toBe(200);
  await expect(a).toHaveURL(new RegExp(`item=${lama.key}$`));
  // Read-only (T30): the title is text, under the archived banner.
  await expect(panel(a).locator("[data-panel-title]")).toHaveText("Format laporan lama");
  await expect(panel(a).locator("[data-archived-banner]")).toBeVisible();
  // No new relations from an archived task.
  await expect(groupRows(a, "Terkait").first()).toContainText(laporan.key);
  await expect(relSection(a).getByRole("button", { name: "Tambah relasi" })).toHaveCount(0);
  await expect(relSection(a).getByRole("button", { name: "Hapus relasi" })).toHaveCount(0);
  await expect(a.locator(`[data-item-id="${lama.id}"]`)).toHaveCount(0);
  await a.goBack();
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toHaveValue("Laporan harian");

  // Archived under the open panel (by another session): it stays open, from a fresh lookup, read-only.
  await expect(relSection(a).getByRole("button", { name: "Tambah relasi" })).toBeVisible();
  const again = a.waitForResponse((r) => r.url().includes(`/api/items/lookup?key=${laporan.key}`));
  await archive(a.request, project, laporan);
  expect((await again).status()).toBe(200);
  await expect(panel(a).locator("[data-panel-title]")).toHaveText("Laporan harian");
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toHaveCount(0);
  await expect(relSection(a).getByRole("button", { name: "Tambah relasi" })).toHaveCount(0);
  await expect(a.locator(`[data-item-id="${laporan.id}"]`)).toHaveCount(0);
});

test("a key from a private project the user cannot see shows 'Task tidak ditemukan.'", async ({ browser, a, project }) => {
  const visible = await seed(a.request, project, "Tugas publik");
  const key = `RP${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const res = await a.request.post("/api/projects", { headers: { Origin: ORIGIN }, data: { name: `Rahasia ${key}`, key, emoji: "🔒", is_private: true } });
  expect(res.status(), await res.text()).toBe(201);
  const priv = await res.json();
  const secret = await seed(a.request, { id: priv.id ?? priv.project?.id, key, name: "" }, "Gaji direksi");

  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    // The member opens the private key from a project they can see: the same answer as a missing key.
    const looked = b.waitForResponse((r) => r.url().includes(`/api/items/lookup?key=${secret.key}`));
    await b.goto(`/p/${project.key}?item=${secret.key}`);
    expect((await looked).status()).toBe(404);
    await expect(panel(b).getByRole("status").filter({ hasText: "Task tidak ditemukan." })).toBeVisible();
    await expect(panel(b)).not.toContainText("Gaji direksi");
    // A key that does not exist reads the same.
    await b.goto(`/p/${project.key}?item=${project.key}-9999`);
    await expect(panel(b).getByRole("status").filter({ hasText: "Task tidak ditemukan." })).toBeVisible();
    // And a visible one still opens.
    await b.goto(`/p/${project.key}?item=${visible.key}`);
    await expect(panel(b).getByRole("textbox", { name: "Judul" })).toHaveValue("Tugas publik");
  } finally {
    await bctx.close();
  }
});
