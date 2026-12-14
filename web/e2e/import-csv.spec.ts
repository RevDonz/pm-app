import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ADMIN_STATE_FILE,
  cardIn,
  collectCspViolations,
  createMember,
  createProject,
  expectNoPageOverflow,
  live,
  ORIGIN,
  snapshot,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// Jira and Linear imports (spec §5.10.4). The api allows 5 imports a minute per user: this file does 4.

const JIRA = path.resolve(__dirname, "fixtures/jira-sample.csv");
const LINEAR = path.resolve(__dirname, "fixtures/linear-sample.csv");
const UNCERTAIN = "Impor belum pasti selesai. Buka papan untuk memeriksa. Mengimpor lagi aman: task yang sudah masuk akan dilewati.";
const ALL_DUPLICATES = "Semua issue di berkas ini sudah pernah diimpor. Tidak ada task baru.";

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ admin: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "V"));
    await ctx.close();
  },
  admin: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Budi");
});

const next = (page: Page) => page.getByRole("button", { name: "Lanjut", exact: true });

/** Opens the import page, picks the source and its file. */
async function pick(page: Page, project: TestProject, source: "Jira" | "Linear", file: string) {
  await page.goto(`/p/${project.key}/import`);
  await page.getByRole("radio", { name: source }).check();
  await page.getByLabel(/pilih berkas/).setInputFiles(file);
  await expect(page.getByTestId("picked-file")).toBeVisible();
}

test("Jira sample through all five steps, then Buka papan shows the tasks", async ({ admin: page, project }) => {
  const violations = await collectCspViolations(page);
  let previews = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/import/jira/preview")) previews++;
  });
  await page.goto(`/p/${project.key}/settings`);
  await expect(page.getByText("Pindahkan task dari ekspor Trello, Jira, atau Linear ke proyek ini.")).toBeVisible();
  await page.getByRole("link", { name: "Impor…" }).click();
  await expect(page).toHaveURL(`/p/${project.key}/import`);
  await page.getByRole("radio", { name: "Jira" }).check();
  await expect(page.getByText("Jira: Filter issue → Export → Export Excel CSV (all fields).")).toBeVisible();
  await page.getByLabel(/pilih berkas/).setInputFiles(JIRA);
  await expect(page.getByTestId("picked-file")).toContainText("jira-sample.csv");
  expect(previews, "nothing is sent before Lanjut").toBe(0);

  await next(page).click();
  await expect(page.getByRole("heading", { name: "Petakan status" })).toBeFocused();
  expect(previews).toBe(1);
  const review = page.getByLabel(/^Code Review/);
  await expect(review.getByRole("option", { name: "Menunggu Konfirmasi" })).toHaveCount(0);
  await review.selectOption({ label: "Pilih status…" });
  await expect(next(page)).toBeDisabled();
  await expect(page.getByText("Petakan semua status dulu.")).toBeVisible();
  await review.selectOption({ label: "In Review" });
  await next(page).click();

  await expect(page.getByLabel(/^Rina Contoh/)).toHaveValue("");
  await page.getByLabel(/^Rina Contoh/).selectOption({ label: "Admin E2E" });
  await next(page).click();
  await expect(page.getByLabel("Buat modul dari Epic dan Komponen")).toBeChecked();
  await next(page).click();

  await expect(page.getByTestId("review")).toHaveText("12 issue, 3 komentar");
  await expect(page.getByText(/Impor besar menahan perubahan di proyek ini hingga satu menit\./)).toBeVisible();
  await page.getByRole("button", { name: "Impor 12 task" }).click();
  await expect(page.getByTestId("import-result")).toHaveText("12 task diimpor, 3 komentar.");
  await expect(page.getByText(/Dibuat baru: .*label, .*modul/)).toBeVisible();

  await page.getByRole("link", { name: "Buka papan" }).click();
  await expect(page).toHaveURL(`/p/${project.key}`);
  await expect(cardIn(page, "In Review", /Review kode/)).toBeVisible();
  await expect(cardIn(page, "In Progress", /Checkout baru/)).toBeVisible();
  // Resolution Won't Fix: cancelled, not Done. That column starts collapsed.
  await page.getByRole("button", { name: /^Dibatalkan/ }).click();
  await expect(cardIn(page, "Dibatalkan", /Tombol bayar mati/)).toBeVisible();
  expect(await violations()).toEqual([]);
});

test("Linear sample: triage issue lands in Intake (badge)", async ({ admin: page, project }) => {
  await pick(page, project, "Linear", LINEAR);
  await next(page).click();
  await expect(page.getByText("Menjadi permintaan Intake")).toBeVisible();
  await next(page).click();
  await next(page).click();
  await expect(page.getByLabel("Jadikan issue Triage permintaan Intake")).toBeChecked();
  await expect(page.getByLabel("Sertakan issue yang diarsipkan")).not.toBeChecked();
  await next(page).click();
  await expect(page.getByText("Komentar tidak tersedia di ekspor CSV Linear.")).toBeVisible();
  await page.getByRole("button", { name: "Impor hingga 10 task" }).click();
  // Two archived issues stay out.
  await expect(page.getByTestId("import-result")).toHaveText("8 task diimpor, 0 komentar. 2 dilewati karena diarsipkan di sumbernya.");
  await page.getByRole("link", { name: "Buka papan" }).click();
  await expect(page.getByRole("link", { name: "Intake, 1 menunggu" })).toBeVisible();
  await page.getByRole("link", { name: "Intake, 1 menunggu" }).click();
  await expect(page.getByText("Laporan masuk").first()).toBeVisible();
});

test("importing the same file again reports all as duplicates, also after deleting one task", async ({ admin: page, project }) => {
  await pick(page, project, "Jira", JIRA);
  await next(page).click();
  await next(page).click();
  await next(page).click();
  await next(page).click();

  // The first import reaches the server, but its answer is lost on the way back. Lost inside the page: a
  // request replayed with route.fetch() may not carry the file part of a multipart body.
  await page.evaluate((path) => {
    const real = window.fetch;
    window.fetch = async (input, init) => {
      const res = await real(input, init);
      if (String(input) !== path) return res;
      window.fetch = real;
      throw new TypeError("Failed to fetch");
    };
  }, `/api/projects/${project.id}/import/jira`);
  await page.getByRole("button", { name: "Impor 12 task" }).click();
  await expect(page.getByText(UNCERTAIN)).toBeVisible();
  await expect(page.getByRole("link", { name: "Buka papan" })).toBeVisible();
  expect((await snapshot(page.request, project.id)).items).toHaveLength(12);

  // Again, as the text says: nothing doubles.
  await page.getByRole("button", { name: "Impor lagi" }).click();
  await expect(page.getByTestId("import-result")).toHaveText(ALL_DUPLICATES);
  const items = (await snapshot(page.request, project.id)).items;
  expect(items).toHaveLength(12);

  const gone = await page.request.delete(`/api/items/${items[0].id}`, { headers: { Origin: ORIGIN } });
  expect(gone.status(), await gone.text()).toBeLessThan(300);
  await page.getByRole("button", { name: "Impor berkas lain" }).click();
  await page.getByLabel(/pilih berkas/).setInputFiles(JIRA);
  await next(page).click();
  await expect(page.getByTestId("all-duplicates")).toContainText(ALL_DUPLICATES);
  await expect(page.getByTestId("all-duplicates")).toContainText("1 di antaranya sudah dihapus dari proyek ini dan tidak dibuat ulang.");
  expect((await snapshot(page.request, project.id)).items).toHaveLength(11);
});

test("a reload during an import lands on the uncertain state, not on an empty wizard", async ({ admin: page, project }) => {
  await pick(page, project, "Jira", JIRA);
  for (let i = 0; i < 4; i++) await next(page).click();
  await page.route(`**/api/projects/${project.id}/import/jira`, () => {}); // never answered
  await page.getByRole("button", { name: "Impor 12 task" }).click();
  await expect(page.getByRole("heading", { name: "Mengimpor… Jangan tutup tab ini." })).toBeFocused();
  await expect(page.getByText(/Sudah berjalan [1-9]\d* detik/)).toBeVisible();

  const asked = page.waitForEvent("dialog");
  void page.reload().catch(() => {});
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.accept();
  await expect(page.getByText(UNCERTAIN)).toBeVisible();
  await page.getByRole("button", { name: "Impor lagi" }).click();
  await expect(page.getByRole("radio", { name: "Jira" })).toBeChecked();
  await expect(page.getByText("Pilih berkas ekspor Jira")).toBeVisible();
});

test("a member sees the access message", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state });
  const page = await ctx.newPage();
  await page.goto(`/p/${project.key}/import`);
  await expect(page.getByText("Anda tidak punya akses")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await ctx.close();
});

test("an archived project says why it takes no import", async ({ admin: page, project }) => {
  const res = await page.request.post(`/api/projects/${project.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(res.status(), await res.text()).toBeLessThan(300);
  await page.goto(`/p/${project.key}/import`);
  await expect(page.getByText("Proyek ini diarsipkan, jadi tidak bisa menerima impor.")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
});

test("390px: one step per screen with sticky Lanjut and mapping cards", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  try {
    await pick(page, project, "Jira", JIRA);
    await expectNoPageOverflow(page);
    await next(page).click();

    await expect(page.getByRole("heading", { name: "Petakan status" })).toBeVisible();
    await expect(page.getByText("Langkah 2 dari 5: Status")).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(0); // the sources stay on step 1
    await live(page);
    // Cards: the select is under the name, as wide as the card; Lanjut stays on screen at the top and the end.
    const card = page.locator("[data-mapping-row]").first();
    const select = card.getByRole("combobox");
    const [c, s] = [(await card.boundingBox())!, (await select.boundingBox())!];
    expect(s.width).toBeGreaterThan(c.width * 0.85);
    expect(s.height).toBeGreaterThanOrEqual(44);
    await expect(next(page)).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(700);
    const last = page.locator("[data-mapping-row]").last().getByRole("combobox");
    await last.focus();
    const bar = (await page.getByTestId("step-nav").boundingBox())!;
    const box = (await last.boundingBox())!;
    expect(box.y + box.height, "the focused select is not under the bar").toBeLessThanOrEqual(bar.y);
    await expect(next(page)).toBeInViewport({ ratio: 1 });
    await expectNoPageOverflow(page);
    const axe = await new AxeBuilder({ page }).include("main").analyze();
    expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);

    for (const name of ["Petakan orang", "Opsi", "Tinjau dan impor"]) {
      await next(page).click();
      await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
      await expectNoPageOverflow(page);
    }
    await expect(page.getByRole("button", { name: "Impor 12 task" })).toBeInViewport({ ratio: 1 });
  } finally {
    await ctx.close();
  }
});
