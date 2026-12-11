import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  column,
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

// Archiving tasks (spec §5.3): Arsipkan in the task menu with Urungkan, a whole
// Done column, the Arsip page, and the read-only panel of an archived task. The
// admin's cookies come from global-setup; one member watches from a second browser.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "A"));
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
  member = await createMember(browser, adminState, "Sari");
});

const panel = (p: Page) => p.getByRole("dialog").first();
const snackbar = (p: Page) => p.locator("[data-snackbar]");

/** A task in `status` (created in To Do, then moved: the workflow's own door). */
async function seed(request: APIRequestContext, project: TestProject, title: string, status = "Done", extra: Record<string, unknown> = {}): Promise<ApiItem> {
  const snap = await snapshot(request, project.id);
  const res = await request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title, status_id: statusNamed(snap, "To Do").id, ...extra },
  });
  expect(res.status(), await res.text()).toBe(201);
  const it: ApiItem = await res.json();
  if (status !== "To Do") await moveViaApi(request, it.id, statusNamed(snap, status).id);
  return it;
}

async function archiveViaApi(request: APIRequestContext, id: string): Promise<void> {
  const res = await request.post(`/api/items/${id}/archive`, { headers: { Origin: ORIGIN } });
  expect(res.status(), await res.text()).toBe(200);
}

test("archive from the panel, Urungkan restores it", async ({ a, project }) => {
  const open = await seed(a.request, project, "Masih dikerjakan", "To Do");
  const done = await seed(a.request, project, "Laporan selesai");

  // A task that is not closed: Arsipkan is there, disabled, with the reason as text.
  await a.goto(`/p/${project.key}?item=${open.key}`);
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toBeVisible();
  await live(a);
  await panel(a).getByRole("button", { name: `Aksi lain untuk ${open.key}` }).click();
  const blocked = a.getByRole("menuitem", { name: /^Arsipkan/ });
  await expect(blocked).toHaveAttribute("aria-disabled", "true");
  await expect(blocked).toContainText("Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan.");
  await a.keyboard.press("Escape");

  // A done task: archived at once, the panel closes, the snackbar offers Urungkan.
  await a.goto(`/p/${project.key}?item=${done.key}`);
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toBeVisible();
  await live(a);
  await panel(a).getByRole("button", { name: `Aksi lain untuk ${done.key}` }).click();
  await a.getByRole("menuitem", { name: "Arsipkan" }).click();
  await expect(a.getByRole("dialog")).toHaveCount(0);
  await expect(cardIn(a, "Done", "Laporan selesai")).toHaveCount(0);
  await expect(snackbar(a)).toContainText(`${done.key} diarsipkan.`);
  await expect(a.locator('[data-column-heading]:focus')).toHaveCount(1); // focus went to the Done column's heading
  await expect.poll(() => new URL(a.url()).searchParams.get("item")).toBeNull();

  await snackbar(a).getByRole("button", { name: "Urungkan" }).click();
  await expect(snackbar(a)).toHaveCount(0);
  await expect(cardIn(a, "Done", "Laporan selesai")).toBeVisible();
  // Restored for good: the server's copy is not archived.
  const snap = await snapshot(a.request, project.id);
  expect(snap.items.some((it) => it.id === done.id)).toBe(true);
});

test("archive a whole Done column with one skipped parent: '… diarsipkan. 1 dilewati karena sub-task belum selesai.'", async ({ a, project }) => {
  const parent = await seed(a.request, project, "Induk rilis");
  await seed(a.request, project, "Anak belum selesai", "To Do", { parent_id: parent.id });
  await seed(a.request, project, "Selesai satu");
  await seed(a.request, project, "Selesai dua");

  await a.goto(`/p/${project.key}`);
  await expect(cardIn(a, "Done", "Selesai dua")).toBeVisible();
  await live(a);
  // Open columns have no such menu.
  await expect(column(a, "To Do").getByRole("button", { name: "Aksi kolom To Do" })).toHaveCount(0);
  await column(a, "Done").getByRole("button", { name: "Aksi kolom Done" }).click();
  await a.getByRole("menuitem", { name: "Arsipkan semua di kolom ini…" }).click();

  const dialog = a.getByRole("dialog", { name: "Arsipkan 3 task di kolom Done?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Task tetap bisa dicari dan dipulihkan dari halaman Arsip.");
  await dialog.getByRole("button", { name: "Arsipkan" }).click();
  await expect(dialog.getByRole("status")).toHaveText("2 diarsipkan. 1 dilewati karena sub-task belum selesai.");
  await dialog.getByRole("button", { name: "Tutup" }).first().click();
  await expect(a.getByRole("dialog")).toHaveCount(0);

  // Only the parent stays; the sub-task was never archived along with anything.
  await expect(cardIn(a, "Done", "Induk rilis")).toBeVisible();
  await expect(cardIn(a, "Done", "Selesai satu")).toHaveCount(0);
  await expect(cardIn(a, "Done", "Selesai dua")).toHaveCount(0);
  await expect(cardIn(a, "To Do", "Anak belum selesai")).toBeVisible();
});

test("the archive page finds and restores a task", async ({ a, project }) => {
  const one = await seed(a.request, project, "Laporan kuartal unik");
  const two = await seed(a.request, project, "Rekap mingguan");
  await archiveViaApi(a.request, one.id);
  await archiveViaApi(a.request, two.id);

  await a.goto(`/p/${project.key}/archive`);
  await expect(a.getByRole("heading", { name: "Arsip" })).toBeVisible();
  const rows = a.locator("[data-archived-row]");
  await expect(rows).toHaveCount(2);
  // Newest archive first; "Diarsipkan {day}".
  await expect(rows.first()).toContainText(two.key);
  await expect(rows.first()).toContainText(/Diarsipkan \d{1,2} \w{3}/);
  await live(a);

  await a.getByRole("searchbox", { name: "Cari di arsip" }).fill("kuartal");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Laporan kuartal unik");
  await expect(rows.first()).toContainText("Done");

  await a.getByRole("searchbox", { name: "Cari di arsip" }).fill("tidak-ada-yang-cocok");
  await expect(a.getByText('Tidak ada task arsip yang cocok dengan "tidak-ada-yang-cocok".')).toBeVisible();

  await a.getByRole("searchbox", { name: "Cari di arsip" }).fill("kuartal");
  await rows.first().getByRole("button", { name: `Pulihkan ${one.key}` }).click();
  await expect(snackbar(a)).toContainText(`${one.key} dipulihkan.`);
  await expect(a.getByText('Tidak ada task arsip yang cocok dengan "kuartal".')).toBeVisible();

  await a.getByRole("link", { name: "Task", exact: true }).click();
  await expect(cardIn(a, "Done", "Laporan kuartal unik")).toBeVisible();
  await expect(cardIn(a, "Done", "Rekap mingguan")).toHaveCount(0);
});

test("an archived task opens read-only with the banner", async ({ a, project }) => {
  const it = await seed(a.request, project, "Arsip hanya baca", "Done", { priority: "high" });
  await archiveViaApi(a.request, it.id);

  await a.goto(`/p/${project.key}?item=${it.key}`);
  const p = panel(a);
  await expect(p.locator("[data-archived-banner]")).toContainText(/^Task ini diarsipkan pada \d{1,2} \w{3} \d{4}\./);
  await expect(p.locator("[data-panel-title]")).toHaveText("Arsip hanya baca");
  // Every field is text: no text box, select or editor anywhere in the panel.
  await expect(p.getByRole("textbox")).toHaveCount(0);
  await expect(p.getByRole("combobox")).toHaveCount(0);
  await expect(p.locator('[contenteditable="true"]')).toHaveCount(0);
  await expect(p.locator("[data-readonly-fields]")).toContainText("Tinggi");
  await expect(p.getByRole("button", { name: "Kirim komentar" })).toHaveCount(0);
  // The menu: Salin tautan only (no Arsipkan, no Hapus).
  await p.getByRole("button", { name: `Aksi lain untuk ${it.key}` }).click();
  await expect(a.getByRole("menuitem", { name: "Salin tautan" })).toBeVisible();
  await expect(a.getByRole("menuitem", { name: /Arsipkan|Hapus task/ })).toHaveCount(0);
  await a.keyboard.press("Escape");
  await live(a);

  await p.getByRole("button", { name: "Pulihkan" }).click();
  await expect(p.locator("[data-archived-banner]")).toHaveCount(0);
  await expect(p.getByRole("textbox", { name: "Judul" })).toHaveValue("Arsip hanya baca");
});

test("the other browser loses the card within 1 s and shows no toast, and gets it back within 1 s on restore", async ({ browser, a, project }) => {
  const it = await seed(a.request, project, "Pindah ke arsip");
  const marker = await seed(a.request, project, "Penanda", "In Review");
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}`);
    await expect(cardIn(b, "Done", "Pindah ke arsip")).toBeVisible();
    await live(b);

    await archiveViaApi(a.request, it.id);
    // The clock starts at the write's answer (spec §8: within 1 s of it).
    const archivedAt = Date.now();
    await expect(cardIn(b, "Done", "Pindah ke arsip")).toHaveCount(0, { timeout: 1000 });
    expect(Date.now() - archivedAt).toBeLessThan(1000);
    // B handles events in project order: once a later change shows (a flash on a visible card), the archive's
    // event came through before it, and a wrongly given toast (shown at once, for 4 s) would be on screen now.
    await moveViaApi(a.request, marker.id, statusNamed(await snapshot(a.request, project.id), "In Progress").id);
    await expect(cardIn(b, "In Progress", "Penanda")).toBeVisible();
    await expect(b.getByText(/menghapus|mengubah|membuat \d+ perubahan/)).toHaveCount(0);

    // Restore (spec §8 "arsip dan pulihkan"): the card is back on B's board within 1 s of the answer.
    const restored = await a.request.post(`/api/items/${it.id}/unarchive`, { headers: { Origin: ORIGIN } });
    const restoredAt = Date.now();
    expect(restored.status(), await restored.text()).toBe(200);
    await expect(cardIn(b, "Done", "Pindah ke arsip")).toBeVisible({ timeout: 1000 });
    expect(Date.now() - restoredAt).toBeLessThan(1000);
  } finally {
    await bctx.close();
  }
});
