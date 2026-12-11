import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  column,
  createItem,
  createMember,
  createProject,
  expectNoPageOverflow,
  linkIn,
  live,
  moveViaApi,
  ORIGIN,
  REQUESTER_LINK,
  snapshot,
  statusNamed,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// Pengaturan proyek › Status (spec §5.1). The admin's cookies come from
// global-setup; one member is invited through Mailpit for the whole file.
let adminState: StorageState;
let member: E2EUser;

const uniq = () => Math.random().toString(36).slice(2, 8);
const DESKTOP = { width: 1280, height: 900 };

const test = base.extend<{ project: TestProject; admin: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "S"));
    await ctx.close();
  },
  admin: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: DESKTOP });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Sinta");
});

/** A status row in the settings list, by its saved name. */
const row = (page: Page, name: string): Locator =>
  page.locator("li[data-status-row]", { has: page.getByRole("textbox", { name: `Nama status ${name}`, exact: true }) });

/** The status names in the settings list, in order. */
const settingsOrder = (page: Page) => page.locator("li[data-status-row] input").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));

/** The board's column names, left to right. */
const boardOrder = (page: Page) => page.locator("[data-testid^='column:']").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")!.slice(7)));

const statusWrite = (page: Page, method: string) =>
  page.waitForResponse((r) => /\/api\/(projects\/[^/]+\/statuses(\/order)?|statuses\/[^/?]+)(\?.*)?$/.test(r.url()) && r.request().method() === method);

async function openSettings(page: Page, project: TestProject) {
  await page.goto(`/p/${project.key}/settings`);
  await expect(page.getByRole("heading", { name: "Status", exact: true })).toBeVisible();
  await expect(page.locator("li[data-status-row]").first()).toBeVisible({ timeout: 15_000 });
  await live(page);
}

async function addStatus(page: Page, name: string, category: string, color?: string) {
  await page.getByRole("button", { name: "Tambah status" }).click();
  const form = page.getByRole("form", { name: "Status baru" });
  await form.getByRole("textbox", { name: "Nama status", exact: true }).fill(name);
  await expect(form.getByRole("combobox", { name: "Kategori", exact: true })).toHaveValue("started"); // the default
  await form.getByRole("combobox", { name: "Kategori", exact: true }).selectOption({ label: category });
  if (color) await form.getByRole("radio", { name: color, exact: true }).check({ force: true });
  const created = statusWrite(page, "POST");
  await form.getByRole("button", { name: "Tambah", exact: true }).click();
  expect((await created).status()).toBe(201);
  await expect(row(page, name)).toBeVisible();
}

async function rename(page: Page, from: string, to: string) {
  const input = page.getByRole("textbox", { name: `Nama status ${from}`, exact: true });
  await input.fill(to);
  const saved = statusWrite(page, "PATCH");
  await input.press("Enter");
  expect((await saved).status()).toBe(200);
  await expect(page.getByRole("textbox", { name: `Nama status ${to}`, exact: true })).toBeVisible();
}

/** Keyboard path of the drag handle: Space lifts, arrows move one row each, Space drops (dnd-kit). */
async function keyboardMove(page: Page, name: string, key: "ArrowUp" | "ArrowDown", times: number) {
  const order = await settingsOrder(page);
  const from = order.indexOf(name) + 1;
  const handle = page.getByRole("button", { name: `Urutkan ${name}`, exact: true });
  await handle.focus();
  const saved = statusWrite(page, "PUT");
  await page.keyboard.press("Space");
  await expect(handle).toHaveAttribute("aria-pressed", "true"); // lifted
  for (let i = 1; i <= times; i++) {
    await page.keyboard.press(key);
    // One row per press, once dnd-kit has measured it (its live region says where the row is).
    const at = key === "ArrowUp" ? from - i : from + i;
    await expect(page.getByText(`${name} di posisi ${at} dari ${order.length}.`)).toBeAttached();
  }
  await page.keyboard.press("Space");
  expect((await saved).status()).toBe(200);
}

function openDelete(page: Page, name: string) {
  return (async () => {
    await page.getByRole("button", { name: `Aksi lain untuk ${name}`, exact: true }).click();
    await page.getByRole("menuitem", { name: "Hapus" }).click();
    const dialog = page.getByRole("dialog", { name: `Hapus status "${name}"?` });
    await expect(dialog).toBeVisible();
    return dialog;
  })();
}

test("admin adds, renames, recolors, reorders and deletes statuses; a member's board follows within 1 s", async ({ browser, admin, project }) => {
  test.setTimeout(90_000); // first visits compile the board and settings pages in dev
  const memberCtx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  try {
    const board = await memberCtx.newPage();
    const memberSettings = await memberCtx.newPage();
    await board.goto(`/p/${project.key}`);
    await expect(column(board, "To Do")).toBeVisible();
    await live(board);
    await memberSettings.goto(`/p/${project.key}/settings`);
    await expect(memberSettings.locator("li[data-status-row]").first()).toBeVisible({ timeout: 15_000 });
    await live(memberSettings); // its recolour check below is a live one too
    await openSettings(admin, project);

    // Add: a review status lands after In Review (the last of its category).
    await addStatus(admin, "QA", "Review");
    await expect(column(board, "QA")).toBeVisible({ timeout: 1000 });
    expect(await boardOrder(board)).toEqual(["Backlog", "To Do", "In Progress", "In Review", "QA", "Menunggu Konfirmasi", "Done", "Dibatalkan"]);

    // Rename.
    await rename(admin, "QA", "Uji QA");
    await expect(column(board, "Uji QA")).toBeVisible({ timeout: 1000 });
    await expect(board.getByTestId("column:QA")).toHaveCount(0);

    // Recolour (the board shows no colour; the member's settings list does).
    await admin.getByRole("button", { name: /^Warna Uji QA:/ }).click();
    await row(admin, "Uji QA").getByRole("radio", { name: "Ungu", exact: true }).check({ force: true });
    const recoloured = statusWrite(admin, "PATCH");
    await row(admin, "Uji QA").getByRole("button", { name: "Simpan" }).click();
    expect((await recoloured).status()).toBe(200);
    await expect(admin.getByRole("button", { name: "Warna Uji QA: Ungu" })).toBeVisible();
    await expect(memberSettings.locator("li[data-status-row]", { hasText: "Uji QA" }).locator("span[style]")).toHaveCSS("background-color", "rgb(122, 46, 152)", {
      timeout: 1000,
    });

    // Reorder with the keyboard: Uji QA two up, before In Progress.
    await keyboardMove(admin, "Uji QA", "ArrowUp", 2);
    expect(await settingsOrder(admin)).toEqual(["Backlog", "To Do", "Uji QA", "In Progress", "In Review", "Menunggu Konfirmasi", "Done", "Dibatalkan"]);
    await expect.poll(() => boardOrder(board), { timeout: 1000 }).toEqual(["Backlog", "To Do", "Uji QA", "In Progress", "In Review", "Menunggu Konfirmasi", "Done", "Dibatalkan"]);

    // Delete with its task: only open statuses are offered, the task moves to the chosen one.
    const snap = await snapshot(admin.request, project.id);
    await createItem(admin.request, project.id, "Kartu di QA", statusNamed(snap, "Uji QA").id);
    await expect(cardIn(board, "Uji QA", "Kartu di QA")).toBeVisible();
    await expect(row(admin, "Uji QA")).toContainText("1 task");
    // A status with tasks keeps its category, and says why.
    await expect(row(admin, "Uji QA").getByRole("combobox", { name: "Kategori Uji QA" })).toBeDisabled();
    await expect(row(admin, "Uji QA").getByText("Kosongkan status ini dulu untuk mengganti kategorinya.")).toBeVisible();

    const dialog = await openDelete(admin, "Uji QA");
    await expect(dialog).toContainText("1 task akan dipindah ke:");
    const target = dialog.getByRole("combobox", { name: "1 task akan dipindah ke:" });
    expect(await target.locator("option").allTextContents()).toEqual(["Backlog", "To Do", "In Progress", "In Review"]);
    await target.selectOption({ label: "In Progress" });
    const deleted = statusWrite(admin, "DELETE");
    await dialog.getByRole("button", { name: "Hapus dan pindahkan" }).click();
    const res = await deleted;
    expect(res.status()).toBe(204);
    expect(res.url()).toContain(`move_to=${statusNamed(snap, "In Progress").id}`);
    await expect(dialog).toBeHidden();
    await expect(board.getByTestId("column:Uji QA")).toHaveCount(0, { timeout: 1000 });
    await expect(cardIn(board, "In Progress", "Kartu di QA")).toBeVisible({ timeout: 1000 });
    await expect(row(admin, "Uji QA")).toHaveCount(0);
    // The keyboard user keeps their place: the ⋯ of the row that took its place.
    await expect(admin.getByRole("button", { name: "Aksi lain untuk In Progress" })).toBeFocused();
  } finally {
    await memberCtx.close();
  }
});

test("requester flow still works after status edits", async ({ browser, admin, project }) => {
  test.setTimeout(90_000);
  await openSettings(admin, project);

  // Add a second Done status, rename it and put it first among the Done ones.
  await addStatus(admin, "Rilis", "Selesai");
  await rename(admin, "Rilis", "Sudah Rilis");
  await keyboardMove(admin, "Sudah Rilis", "ArrowUp", 1);
  expect((await settingsOrder(admin)).slice(-3)).toEqual(["Sudah Rilis", "Done", "Dibatalkan"]);

  // Delete the old Done with its task: only the other Done status is a valid target.
  let snap = await snapshot(admin.request, project.id);
  const old = await createItem(admin.request, project.id, "Tugas lama selesai", statusNamed(snap, "To Do").id);
  await moveViaApi(admin.request, old.id, statusNamed(snap, "Done").id);
  await expect(row(admin, "Done")).toContainText("1 task");
  let dialog = await openDelete(admin, "Done");
  const target = dialog.getByRole("combobox", { name: "1 task akan dipindah ke:" });
  expect(await target.locator("option").allTextContents()).toEqual(["Sudah Rilis"]);
  const deleted = statusWrite(admin, "DELETE");
  await dialog.getByRole("button", { name: "Hapus dan pindahkan" }).click();
  expect((await deleted).status()).toBe(204);
  await expect(row(admin, "Done")).toHaveCount(0);

  // A requester task waits for confirmation.
  const me = await (await admin.request.get("/api/me")).json();
  const requester = `pemohon-${uniq()}@e2e.test`;
  snap = await snapshot(admin.request, project.id);
  const created = await admin.request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title: "Cetak kartu anggota", status_id: statusNamed(snap, "In Progress").id, requester_email: requester, requester_name: "Rina", assignee_ids: [(me.user ?? me).id] },
  });
  expect(created.status(), await created.text()).toBe(201);
  const item = (await created.json()) as { id: string; key: string };
  await moveViaApi(admin.request, item.id, statusNamed(snap, "Menunggu Konfirmasi").id);

  // The awaiting status with a running confirmation cannot go, even with another awaiting status to move to.
  await addStatus(admin, "Cek Pemohon", "Menunggu Konfirmasi");
  await expect(row(admin, "Menunggu Konfirmasi")).toContainText("1 task");
  dialog = await openDelete(admin, "Menunggu Konfirmasi");
  expect(await dialog.getByRole("combobox").locator("option").allTextContents()).toEqual(["Cek Pemohon"]);
  const refused = statusWrite(admin, "DELETE");
  await dialog.getByRole("button", { name: "Hapus dan pindahkan" }).click();
  expect((await refused).status()).toBe(409);
  await expect(dialog.getByRole("alert")).toHaveText("Masih ada task yang menunggu konfirmasi pemohon di status ini.");
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(row(admin, "Menunggu Konfirmasi")).toBeVisible();

  // The requester confirms through the Mailpit link; the task lands in the remaining Done status.
  let token = "";
  await expect
    .poll(async () => (token = await linkIn(requester, REQUESTER_LINK, (s) => s.includes("Mohon konfirmasi"))), { timeout: 30_000 })
    .not.toBe("");
  const reqCtx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await reqCtx.newPage();
    await page.goto(`/r/${token}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Cetak kartu anggota", { timeout: 20_000 });
    await page.getByRole("button", { name: "Sudah sesuai" }).click();
    await page.getByRole("button", { name: "Ya, sudah sesuai" }).click();
    await expect(page.getByText("Terima kasih! Permintaan Anda ditandai selesai 🎉")).toBeVisible();
  } finally {
    await reqCtx.close();
  }
  snap = await snapshot(admin.request, project.id);
  const landed = snap.items.find((i) => i.id === item.id);
  expect(landed?.status_id).toBe(statusNamed(snap, "Sudah Rilis").id);
  await admin.goto(`/p/${project.key}`);
  await expect(cardIn(admin, "Sudah Rilis", "Cetak kartu anggota")).toBeVisible();
});

test("a member sees 'Hanya admin yang bisa mengubah status.'", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: DESKTOP });
  try {
    const page = await ctx.newPage();
    await page.goto(`/p/${project.key}/settings`);
    await expect(page.getByText("Hanya admin yang bisa mengubah status.")).toBeVisible();
    const list = page.getByRole("list", { name: "Daftar status" });
    await expect(list.getByRole("listitem")).toHaveCount(7);
    await expect(list.getByRole("listitem").first()).toContainText("Backlog");
    await expect(list.getByRole("textbox")).toHaveCount(0);
    await expect(list.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Tambah status" })).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});

test("390px: ↑/↓ reorder", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await ctx.newPage();
    await openSettings(page, project);
    await expectNoPageOverflow(page);
    // Phones get buttons instead of the drag handle.
    await expect(page.getByRole("button", { name: "Urutkan Backlog" })).toBeHidden();
    const down = page.getByRole("button", { name: "Turunkan Backlog" });
    await expect(down).toBeVisible();
    expect((await down.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByRole("button", { name: "Naikkan Backlog" })).toBeDisabled();

    const saved = statusWrite(page, "PUT");
    await down.click();
    expect((await saved).status()).toBe(200);
    expect((await settingsOrder(page)).slice(0, 2)).toEqual(["To Do", "Backlog"]);
    // The focus stays on the button that was pressed, now in its new place.
    await expect(down).toBeFocused();
    await expect.poll(async () => (await snapshot(page.request, project.id)).statuses.map((s) => s.name).slice(0, 2)).toEqual(["To Do", "Backlog"]);

    await page.getByRole("button", { name: "Naikkan Backlog" }).click();
    await expect.poll(() => settingsOrder(page)).toEqual(["Backlog", "To Do", "In Progress", "In Review", "Menunggu Konfirmasi", "Done", "Dibatalkan"]);
    // At the top again: Naikkan is off, so the focus moved to Turunkan.
    await expect(page.getByRole("button", { name: "Turunkan Backlog" })).toBeFocused();
    await expectNoPageOverflow(page);
  } finally {
    await ctx.close();
  }
});
