import { expect, test as base, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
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

// Sub-tasks, start date, estimate and the card chips (spec §5.2). The admin's
// cookies come from global-setup; one member is invited for the realtime check.
let adminState: StorageState;
let member: E2EUser;

const PHONE = { width: 390, height: 844 };

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "T"));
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
  member = await createMember(browser, adminState, "Wulan");
});

const panel = (p: Page) => p.getByRole("dialog").first();
/** A section's disclosure button ("Sub-task · 0/2" and the like). */
const sectionHead = (p: Page, title: string) => panel(p).getByRole("button", { name: new RegExp(`^${title}(\\s·|$)`) });
/** The sub-task chip of a card or row (role="img", named in full). */
const subtaskChip = (scope: Locator, label: string) => scope.getByRole("img", { name: `Sub-task ${label}`, exact: true });
/**
 * A card behind the open panel: the modal panel hides the board from the
 * accessibility tree, so it is found by its item id, and its chips by CSS.
 */
const cardBehind = (p: Page, id: string) => p.locator(`[data-item-id="${id}"]`);
const chipBehind = (card: Locator, meta: string, label: string) => card.locator(`[data-meta="${meta}"][aria-label="${label}"]`);

async function seed(request: APIRequestContext, project: TestProject, title: string, extra: Record<string, unknown> = {}): Promise<ApiItem> {
  const snap = await snapshot(request, project.id);
  const res = await request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title, status_id: statusNamed(snap, "To Do").id, ...extra },
  });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function openItem(p: Page, project: TestProject, key: string) {
  await p.goto(`/p/${project.key}?item=${key}`);
  await expect(panel(p).getByRole("textbox", { name: "Judul" })).toBeVisible();
  await live(p);
}

test("sub-tasks from the panel: progress on card and panel; the other browser sees it within 1 s", async ({ browser, a, project }) => {
  const parent = await seed(a.request, project, "Rilis aplikasi kasir");
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}`);
    await expect(cardIn(b, "To Do", "Rilis aplikasi kasir")).toBeVisible();
    await live(b);

    await openItem(a, project, parent.key);
    // Empty: the section is one row.
    await expect(sectionHead(a, "Sub-task")).toHaveCount(0);
    await panel(a).getByRole("button", { name: "Tambah sub-task", exact: true }).click();
    const add = panel(a).getByRole("combobox", { name: "Tambah sub-task" });
    await expect(add).toBeFocused();
    // Folding it while still empty brings the one-row form back.
    await sectionHead(a, "Sub-task").click();
    await expect(add).toHaveCount(0);
    await panel(a).getByRole("button", { name: "Tambah sub-task", exact: true }).click();
    await expect(add).toBeFocused();
    await expect(add).toHaveAttribute("placeholder", "Tambah sub-task… (Enter)");

    await add.fill("Siapkan printer struk");
    await add.press("Enter");
    await expect(panel(a).getByRole("list", { name: "Daftar sub-task" }).getByRole("listitem")).toHaveCount(1);
    await add.fill("Latih kasir");
    const created = a.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}/items`) && r.request().method() === "POST");
    await add.press("Enter");
    expect((await created).status()).toBe(201);
    const sentAt = Date.now();

    // The other browser: the parent's card shows the progress within 1 s.
    await expect(subtaskChip(cardIn(b, "To Do", "Rilis aplikasi kasir"), "0/2 selesai")).toBeVisible({ timeout: 1000 });
    expect(Date.now() - sentAt).toBeLessThan(1000);
    // Each sub-task card names its parent.
    await expect(cardIn(b, "To Do", "Latih kasir").locator("[data-parent-line]")).toHaveText(`↳ Sub-task dari ${parent.key}`);

    // The panel: the list (status, own key and title), the header count and the progress line.
    const rows = panel(a).getByRole("list", { name: "Daftar sub-task" }).getByRole("listitem");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("To Do");
    await expect(rows.nth(0)).toContainText("Siapkan printer struk");
    await expect(sectionHead(a, "Sub-task")).toHaveText("Sub-task · 0/2");
    await expect(panel(a).locator("[data-subtask-progress]")).toHaveText("0/2 selesai");

    // One child done, one cancelled: done / (children − cancelled).
    const snap = await snapshot(a.request, project.id);
    const kids = snap.items.filter((i) => (i as ApiItem & { parent_id?: string }).parent_id === parent.id);
    expect(kids).toHaveLength(2);
    const printer = kids.find((k) => k.title === "Siapkan printer struk")!;
    const train = kids.find((k) => k.title === "Latih kasir")!;
    const movedAt = Date.now();
    await moveViaApi(a.request, printer.id, statusNamed(snap, "Done").id);
    await expect(subtaskChip(cardIn(b, "To Do", "Rilis aplikasi kasir"), "1/2 selesai")).toBeVisible({ timeout: 1000 });
    expect(Date.now() - movedAt).toBeLessThan(1500);
    await expect(panel(a).locator("[data-subtask-progress]")).toHaveText("1/2 selesai");
    await moveViaApi(a.request, train.id, statusNamed(snap, "Dibatalkan").id);
    await expect(panel(a).locator("[data-subtask-progress]")).toHaveText("1/1 selesai");
    await expect(subtaskChip(cardIn(b, "To Do", "Rilis aplikasi kasir"), "1/1 selesai")).toBeVisible();

    // A sub-task opens from the list; it has no Sub-task section of its own.
    await rows.filter({ hasText: "Latih kasir" }).getByRole("link", { name: "Latih kasir" }).click();
    await expect(a).toHaveURL(new RegExp(`item=${train.key}$`));
    await expect(panel(a).getByRole("textbox", { name: "Judul" })).toHaveValue("Latih kasir");
    await expect(panel(a).locator("[data-parent-row]").getByRole("link", { name: `${parent.key} Rilis aplikasi kasir` })).toBeVisible();
    await expect(panel(a).locator("[data-parent-row]")).toContainText("Sub-task dari");
    await expect(panel(a).getByRole("button", { name: "Tambah sub-task", exact: true })).toHaveCount(0);
  } finally {
    await bctx.close();
  }
});

test("make a task a sub-task through the menu, then detach it", async ({ a, project }) => {
  const parent = await seed(a.request, project, "Migrasi data pelanggan");
  const child = await seed(a.request, project, "Ekspor CSV lama");
  const other = await seed(a.request, project, "Uji coba impor");
  await openItem(a, project, child.key);

  // ⋯ › Jadikan sub-task dari… with a key that is not a task.
  await panel(a).getByRole("button", { name: `Aksi lain untuk ${child.key}` }).click();
  await a.getByRole("menuitem", { name: "Jadikan sub-task dari…" }).click();
  const dialog = a.getByRole("dialog", { name: "Jadikan sub-task", exact: true });
  await expect(dialog).toBeVisible();
  const keyInput = dialog.getByRole("textbox", { name: "Kode task induk" });
  await keyInput.fill("999");
  await dialog.getByRole("button", { name: "Jadikan sub-task", exact: true }).click();
  await expect(dialog).toContainText("Task tidak ditemukan.");

  // The parent's number is enough.
  await keyInput.fill(String(parent.key.split("-")[1]));
  const patched = a.waitForResponse((r) => r.url().endsWith(`/api/items/${child.id}`) && r.request().method() === "PATCH");
  await dialog.getByRole("button", { name: "Jadikan sub-task", exact: true }).click();
  expect((await patched).status()).toBe(200);
  await expect(dialog).toBeHidden();

  const row = panel(a).locator("[data-parent-row]");
  await expect(row.getByRole("link", { name: `${parent.key} Migrasi data pelanggan` })).toBeVisible();
  await expect(panel(a).getByRole("list", { name: "Daftar aktivitas" })).toContainText(`menjadikan task ini sub-task dari ${parent.key}`);
  await expect(chipBehind(cardBehind(a, parent.id), "subtasks", "Sub-task 0/1 selesai")).toBeAttached();

  // The parent now has a sub-task: it cannot become one itself (checked before sending, in the api's order).
  await row.getByRole("link", { name: `${parent.key} Migrasi data pelanggan` }).click();
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toHaveValue("Migrasi data pelanggan");
  await expect(panel(a).getByRole("list", { name: "Daftar sub-task" })).toContainText("Ekspor CSV lama");
  await panel(a).getByRole("button", { name: `Aksi lain untuk ${parent.key}` }).click();
  await a.getByRole("menuitem", { name: "Jadikan sub-task dari…" }).click();
  await dialog.getByRole("textbox", { name: "Kode task induk" }).fill(child.key);
  await dialog.getByRole("button", { name: "Jadikan sub-task", exact: true }).click();
  await expect(dialog).toContainText("Task itu sudah sub-task, jadi tidak bisa menjadi induk.");
  await dialog.getByRole("textbox", { name: "Kode task induk" }).fill(other.key);
  await dialog.getByRole("button", { name: "Jadikan sub-task", exact: true }).click();
  await expect(dialog).toContainText("Task yang punya sub-task tidak bisa dijadikan sub-task.");
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(dialog).toBeHidden();

  // Back on the sub-task: Lepas dari induk.
  await a.goBack();
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toHaveValue("Ekspor CSV lama");
  const detached = a.waitForResponse((r) => r.url().endsWith(`/api/items/${child.id}`) && r.request().method() === "PATCH");
  await panel(a).getByRole("button", { name: "Lepas dari induk" }).click();
  expect((await detached).status()).toBe(200);
  await expect(panel(a).locator("[data-parent-row]")).toHaveCount(0);
  await expect(cardBehind(a, parent.id).locator('[data-meta="subtasks"]')).toHaveCount(0);
  const stored = (await snapshot(a.request, project.id)).items.find((i) => i.id === child.id) as ApiItem & { parent_id?: string };
  expect(stored.parent_id).toBeUndefined();
});

test("start date, estimate and Diblokir on the card", async ({ a, project }) => {
  const blocker = await seed(a.request, project, "Kontrak vendor");
  const item = await seed(a.request, project, "Pasang mesin EDC", { due_date: "2026-12-20" });
  const rel = await a.request.post(`/api/items/${blocker.id}/relations`, { headers: { Origin: ORIGIN }, data: { kind: "blocks", item_id: item.id } });
  expect(rel.status(), await rel.text()).toBe(201);

  await openItem(a, project, item.key);
  const card = cardBehind(a, item.id);
  await expect(card.locator('[data-meta="blocked"]')).toHaveText("Diblokir");
  await expect(panel(a).locator('[data-meta="blocked"]')).toHaveText("Diblokir");

  // Start date after the due date: refused inline, nothing sent.
  const start = panel(a).getByLabel("Tanggal mulai");
  await start.fill("2026-12-21");
  await start.press("Enter");
  await expect(panel(a).getByText("Tanggal mulai harus sebelum atau sama dengan tenggat.")).toBeVisible();
  await start.fill("2026-12-14");
  const saved = a.waitForResponse((r) => r.url().endsWith(`/api/items/${item.id}`) && r.request().method() === "PATCH");
  await start.press("Enter");
  expect((await saved).status()).toBe(200);
  await expect(panel(a).getByRole("list", { name: "Daftar aktivitas" })).toContainText("menetapkan tanggal mulai 14 Des 2026");

  // Estimate: a chip, then Lainnya…, then Kosongkan.
  const group = panel(a).getByRole("radiogroup", { name: "Estimasi" });
  await group.getByRole("radio", { name: "5", exact: true }).click();
  await expect(group.getByRole("radio", { name: "5", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(chipBehind(card, "points", "Estimasi 5 poin")).toBeAttached();
  await panel(a).getByRole("button", { name: "Lainnya…" }).click();
  const other = panel(a).getByRole("spinbutton", { name: "Estimasi lain (0–100)" });
  await other.fill("21");
  await other.press("Enter");
  await expect(panel(a).getByRole("button", { name: "Lainnya: 21" })).toBeVisible();
  await expect(chipBehind(card, "points", "Estimasi 21 poin")).toBeAttached();
  await panel(a).getByRole("button", { name: "Kosongkan" }).click();
  await expect(card.locator('[data-meta="points"]')).toHaveCount(0);

  // The blocker is done: Diblokir goes.
  const snap = await snapshot(a.request, project.id);
  await moveViaApi(a.request, blocker.id, statusNamed(snap, "Done").id);
  await expect(card.locator('[data-meta="blocked"]')).toHaveCount(0);
  await expect(panel(a).locator('[data-meta="blocked"]')).toHaveCount(0);
});

test("390px: one-column fields, sections below Deskripsi collapsed, rows ≥ 44 px", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, hasTouch: true, isMobile: true });
  try {
    const p = await ctx.newPage();
    const parent = await seed(ctx.request, project, "Pindah gudang");
    await seed(ctx.request, project, "Sewa truk", { parent_id: parent.id });
    await seed(ctx.request, project, "Label rak baru", { parent_id: parent.id });
    await openItem(p, project, parent.key);

    // One column: the fields stack.
    const x = async (l: Locator) => (await l.boundingBox())!.x;
    const tipe = panel(p).getByLabel("Tipe");
    const prioritas = panel(p).getByLabel("Prioritas");
    expect(await x(tipe)).toBe(await x(prioritas));
    expect(await x(panel(p).getByLabel("Tanggal mulai"))).toBe(await x(panel(p).getByLabel("Tenggat")));
    expect((await prioritas.boundingBox())!.y).toBeGreaterThan((await tipe.boundingBox())!.y);
    for (const r of await panel(p).getByRole("radiogroup", { name: "Estimasi" }).getByRole("radio").all()) {
      expect((await r.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }

    // Below Deskripsi every section starts folded, its header ≥ 44 px.
    for (const title of ["Sub-task", "Pemohon", "Komentar", "Aktivitas"]) {
      const head = sectionHead(p, title);
      await expect(head).toHaveAttribute("aria-expanded", "false");
      expect((await head.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await expect(sectionHead(p, "Sub-task")).toHaveText("Sub-task · 0/2");
    await expect(panel(p).getByRole("list", { name: "Daftar sub-task" })).toBeHidden();

    await sectionHead(p, "Sub-task").click();
    await expect(sectionHead(p, "Sub-task")).toHaveAttribute("aria-expanded", "true");
    const rows = panel(p).getByRole("list", { name: "Daftar sub-task" }).getByRole("listitem");
    await expect(rows).toHaveCount(2);
    for (const r of await rows.all()) expect((await r.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await panel(p).getByRole("combobox", { name: "Tambah sub-task" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // Folding keeps what was typed (a comment draft is not lost).
    await sectionHead(p, "Komentar").click();
    await expect(panel(p).getByRole("textbox", { name: "Komentar baru" })).toBeVisible();
    const sx = await p.evaluate(() => document.documentElement.scrollWidth);
    expect(sx).toBeLessThanOrEqual(PHONE.width);
  } finally {
    await ctx.close();
  }
});
