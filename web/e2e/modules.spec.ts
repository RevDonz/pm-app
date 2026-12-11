import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, cardIn, createMember, createProject, live, ORIGIN, snapshot, statusNamed, type ApiItem, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Modules (spec §5.8, §8 "Sinkron < 1 detik antar-browser … modul").
let adminState: StorageState;
let member: E2EUser;

const DESKTOP = { width: 1280, height: 900 };
const H = { Origin: ORIGIN };

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "M"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: DESKTOP });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Sari");
});

async function seed(request: APIRequestContext, project: TestProject, title: string, extra: Record<string, unknown> = {}): Promise<ApiItem> {
  const snap = await snapshot(request, project.id);
  const res = await request.post(`/api/projects/${project.id}/items`, { headers: H, data: { title, status_id: statusNamed(snap, "To Do").id, ...extra } });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

const progress = (p: Page, label: "Task" | "Poin") => p.locator(`[data-module-progress="${label}"]`);

test("create a module, add tasks from its page; the other browser sees the module within 1 s", async ({ browser, a, project }) => {
  const existing = await seed(a.request, project, "Validasi kartu", { estimate_points: 3 });
  await seed(a.request, project, "Di luar modul");
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: DESKTOP });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}/modules`);
    await live(b);
    await expect(b.getByText("Belum ada modul. Kelompokkan task per fitur atau bagian aplikasi.")).toBeVisible();

    // Buat modul: Nama, Deskripsi, Penanggung jawab, Mulai, Target.
    await a.goto(`/p/${project.key}/modules`);
    await live(a);
    await a.getByRole("button", { name: "Buat modul" }).click();
    const dialog = a.getByRole("dialog", { name: "Buat modul" });
    await dialog.getByLabel("Nama").fill("Pembayaran");
    await dialog.getByLabel(/Deskripsi/).fill("QRIS dan kartu");
    const lead = dialog.getByLabel(/Penanggung jawab/);
    const leadName = (await lead.locator("option").nth(1).innerText()).trim();
    await lead.selectOption({ label: leadName });
    await dialog.getByLabel(/Mulai/).fill("2027-01-04");
    await dialog.getByLabel(/Target/).fill("2027-01-20");
    // The clock starts at the create's answer (as in every other two-browser check): the trip to B is measured,
    // not the write itself or a dialog chunk compiled on first use in dev.
    const created = a.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}/modules`) && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Simpan" }).click();
    expect((await created).status()).toBe(201);
    const started = Date.now();
    await expect(b.getByRole("link", { name: /Pembayaran/ })).toBeVisible({ timeout: 1000 });
    expect(Date.now() - started).toBeLessThan(1000);
    await expect(dialog).toBeHidden();
    // The card: name, lead, target, progress.
    const card = a.getByRole("link", { name: /Pembayaran/ });
    await expect(card).toContainText(/Target 20 Jan( 2027)?/);
    await expect(card).toContainText("QRIS dan kartu");
    await expect(card.getByRole("img", { name: leadName })).toBeVisible();
    await expect(card).toContainText("Belum ada task");

    // Its page: the quick add fills module_ids, Tambah task picks from the board.
    await card.click();
    await expect(a.getByRole("heading", { level: 2, name: "Pembayaran" })).toBeVisible();
    await expect(a.getByText(`Penanggung jawab: ${leadName}`)).toBeVisible();
    await expect(a.getByText("Belum ada task di modul ini.")).toBeVisible();
    await expect(a.getByText(/Masuk ke To Do · Pembayaran\./)).toBeVisible();
    const quick = a.getByRole("combobox", { name: "Tambah task" });
    await quick.fill("Halaman checkout");
    await quick.press("Enter");
    const rows = a.getByRole("table", { name: "Daftar task" }).locator("tbody tr");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Halaman checkout");
    await expect(rows.first()).not.toHaveAttribute("aria-busy", "true");

    await a.getByRole("button", { name: "Tambah task" }).click();
    const add = a.getByRole("dialog", { name: "Tambah task ke Pembayaran" });
    await expect(add.getByRole("checkbox", { name: /Halaman checkout/ })).toHaveCount(0); // already in
    await add.getByRole("checkbox", { name: /Validasi kartu/ }).check();
    await add.getByRole("button", { name: "Tambahkan 1 task" }).click();
    await expect(add).toBeHidden();
    await expect(a.getByText("1 task ditambahkan ke Pembayaran.")).toBeVisible();
    await expect(rows).toHaveCount(2);
    await expect(progress(a, "Task")).toHaveText("0 dari 2 task selesai");
    await expect(progress(a, "Poin")).toHaveText("0 dari 3 poin selesai");

    // Finish one: both progress lines follow at once.
    await a.getByRole("button", { name: `Pindahkan ${existing.key} ke…` }).click();
    await a.getByRole("menuitem", { name: /Done/ }).click();
    await expect(progress(a, "Task")).toHaveText("1 dari 2 task selesai");
    await expect(progress(a, "Poin")).toHaveText("3 dari 3 poin selesai");

    // The server agrees: membership and the list card's progress.
    const snap = await snapshot(a.request, project.id);
    const mod = (snap as unknown as { modules: { id: string; name: string }[] }).modules.find((m) => m.name === "Pembayaran")!;
    const inModule = (snap.items as (ApiItem & { module_ids?: string[] })[]).filter((it) => it.module_ids?.includes(mod.id)).map((it) => it.title);
    expect(inModule.sort()).toEqual(["Halaman checkout", "Validasi kartu"]);
    await expect(b.getByRole("link", { name: /Pembayaran/ })).toContainText("1 dari 2 task selesai", { timeout: 5000 });

    // Board cards never show modules; the Daftar's "Modul" column is opt-in.
    await a.goto(`/p/${project.key}?view=board`);
    await live(a);
    await expect(cardIn(a, "To Do", "Halaman checkout")).toBeVisible();
    await expect(cardIn(a, "To Do", "Halaman checkout")).not.toContainText("Pembayaran");
    await a.goto(`/p/${project.key}?view=list`);
    const table = a.getByRole("table", { name: "Daftar task" });
    await expect(table.getByRole("columnheader", { name: "Modul" })).toHaveCount(0);
    await a.getByRole("button", { name: "Kolom Modul" }).click();
    await expect(a.getByRole("button", { name: "Kolom Modul" })).toHaveAttribute("aria-pressed", "true");
    await expect(table.getByRole("columnheader", { name: "Modul" })).toBeVisible();
    await expect(table.locator("tbody tr", { hasText: "Halaman checkout" }).locator('[data-meta="modules"]')).toHaveText("Pembayaran");
    await expect(table.locator("tbody tr", { hasText: "Di luar modul" }).locator('[data-meta="modules"]')).toHaveCount(0);
    // The choice stays on this device.
    await a.reload();
    await expect(a.getByRole("table", { name: "Daftar task" }).getByRole("columnheader", { name: "Modul" })).toBeVisible();
  } finally {
    await bctx.close();
  }
});

test("deleting a module keeps its tasks and clears the chip in the panel", async ({ browser, a, project }) => {
  const res = await a.request.post(`/api/projects/${project.id}/modules`, { headers: H, data: { name: "Laporan" } });
  expect(res.status(), await res.text()).toBe(201);
  const mod: { id: string } = await res.json();
  const other = await a.request.post(`/api/projects/${project.id}/modules`, { headers: H, data: { name: "Ekspor" } });
  expect(other.status()).toBe(201);
  const task = await seed(a.request, project, "Grafik bulanan", { module_ids: [mod.id] });

  // The other browser shows the Daftar with the "Modul" column, and has the task open: its "Modul" field shows the module.
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: DESKTOP });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}?view=list`);
    await live(b);
    await b.getByRole("button", { name: "Kolom Modul" }).click();
    // A CSS locator: behind the open panel the list is aria-hidden, which role queries skip.
    const row = b.locator(`tbody tr[data-item-id="${task.id}"]`);
    await expect(row.locator('[data-meta="modules"]')).toHaveText("Laporan");
    await b.goto(`/p/${project.key}?view=list&item=${task.key}`);
    await live(b);
    const field = b.getByRole("dialog").getByLabel("Modul", { exact: true });
    await expect(field).toHaveText("Laporan");

    // The panel's multi-select lists the modules by name.
    await field.click();
    await expect(b.getByRole("menuitemcheckbox")).toHaveText(["Ekspor", "Laporan"]);
    await expect(b.getByRole("menuitemcheckbox", { name: "Laporan" })).toHaveAttribute("aria-checked", "true");
    await b.keyboard.press("Escape");

    await a.goto(`/p/${project.key}/modules/${mod.id}`);
    await live(a);
    await expect(a.getByRole("table", { name: "Daftar task" }).locator("tbody tr")).toHaveCount(1);
    await a.getByRole("button", { name: "Aksi lain untuk Laporan" }).click();
    await a.getByRole("menuitem", { name: "Hapus" }).click();
    const confirm = a.getByRole("dialog", { name: "Hapus modul Laporan?" });
    await expect(confirm).toContainText("Task tidak ikut terhapus.");
    await confirm.getByRole("button", { name: "Hapus modul" }).click();
    await expect(a).toHaveURL(new RegExp(`/p/${project.key}/modules$`));
    await expect(a.getByRole("link", { name: /Laporan/ })).toHaveCount(0);
    await expect(a.getByRole("link", { name: /Ekspor/ })).toBeVisible();

    // The chip clears in the other browser's panel within 1 s; the task stays.
    await expect(field).toHaveText("Belum ada", { timeout: 1000 });
    // The store dropped the id from the item (not only the panel): the List row has no module left, the row stays.
    await expect(row).toHaveCount(1);
    await expect(row.locator('[data-meta="modules"]')).toHaveCount(0);
    await expect(row.locator("td").nth(6)).toHaveText("–");
    await expect(b.getByRole("dialog").getByRole("textbox", { name: "Judul" })).toHaveValue("Grafik bulanan");
    const after = await snapshot(a.request, project.id);
    const kept = (after.items as (ApiItem & { module_ids?: string[] })[]).find((it) => it.id === task.id);
    expect(kept).toBeDefined();
    expect(kept!.module_ids ?? []).toEqual([]);
  } finally {
    await bctx.close();
  }
});
