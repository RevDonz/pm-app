import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ADMIN_STATE_FILE, cardIn, collectCspViolations, createMember, createProject, ORIGIN, WIDE, type E2EUser, type StorageState, type TestProject } from "./helpers";

const FIXTURE = path.resolve(__dirname, "fixtures/trello-board.json");
const NOT_IMPORTED =
  "Checklist, lampiran, dan tautan kartu tidak ikut diimpor. Trello hanya mengekspor ±1000 aktivitas terbaru, jadi komentar lama pada papan besar bisa tidak lengkap.";

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ admin: Page; other: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "I"));
    await ctx.close();
  },
  admin: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  other: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Budi");
});

test("trello import creates cards in mapped columns", async ({ admin: page, project }) => {
  const violations = await collectCspViolations(page);
  await page.goto(`/p/${project.key}/settings`);
  await page.getByRole("link", { name: "Impor…" }).click();
  await expect(page).toHaveURL(`/p/${project.key}/import`);

  await page.getByRole("radio", { name: "Trello" }).check();
  await page.getByLabel(/pilih berkas/).setInputFiles(FIXTURE);
  const summary = page.getByTestId("file-summary");
  await expect(summary).toContainText("Proyek Lama");
  await expect(summary).toContainText("6 (1 diarsipkan)");
  await page.getByRole("button", { name: "Lanjut" }).click();

  await page.getByLabel(/^Todo/).selectOption({ label: "To Do" });
  await page.getByLabel(/^Doing/).selectOption({ label: "In Progress" });
  await page.getByLabel(/^Selesai/).selectOption({ label: "Done" });
  await page.getByRole("button", { name: "Lanjut" }).click();

  // Members default to the unmapped option: no user in the project is called Ani or Budi Santoso.
  await expect(page.getByLabel(/^Ani Wijaya/)).toHaveValue("");
  await page.getByRole("button", { name: "Lanjut" }).click();

  await expect(page.getByLabel(/Sertakan kartu yang diarsipkan \(1\)/)).not.toBeChecked();
  await page.getByRole("button", { name: "Lanjut" }).click();

  await expect(page.getByTestId("review")).toContainText("5 kartu akan diimpor");
  await expect(page.getByTestId("review")).toContainText("1 kartu dilewati");
  await expect(page.getByText(NOT_IMPORTED)).toBeVisible();
  await page.getByRole("button", { name: "Impor", exact: true }).click();

  await expect(page.getByTestId("import-result")).toHaveText("5 task diimpor, 3 komentar. 1 kartu dilewati karena pilihan di langkah Status atau Opsi.");
  await page.getByRole("link", { name: "Buka papan" }).click();

  await expect(page).toHaveURL(`/p/${project.key}`);
  await expect(cardIn(page, "To Do", /Setup server/)).toBeVisible();
  await expect(cardIn(page, "To Do", /Tulis dokumen/)).toBeVisible();
  await expect(cardIn(page, "In Progress", /Deploy/)).toBeVisible();
  await expect(cardIn(page, "In Progress", /Perbaiki login/)).toBeVisible();
  await expect(cardIn(page, "Done", /Riset awal/)).toBeVisible();
  await expect(page.getByRole("link", { name: /Kartu arsip/ })).toHaveCount(0);
  expect(await violations()).toEqual([]);
});

test("Trello imported twice reports duplicates", async ({ admin: page, project }) => {
  const run = async () => {
    await page.getByLabel(/pilih berkas/).setInputFiles(FIXTURE);
    for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Lanjut" }).click();
    await page.getByLabel(/Sertakan kartu yang diarsipkan/).check();
    await page.getByRole("button", { name: "Lanjut" }).click();
    await page.getByRole("button", { name: "Impor", exact: true }).click();
  };
  await page.goto(`/p/${project.key}/import`);
  await page.getByRole("radio", { name: "Trello" }).check();
  await run();
  await expect(page.getByTestId("import-result")).toHaveText("6 task diimpor, 3 komentar.");
  await page.getByRole("button", { name: "Impor berkas lain" }).click();
  await run();
  await expect(page.getByTestId("import-result")).toHaveText("Semua kartu di berkas ini sudah pernah diimpor. Tidak ada task baru.");
});

test("a file that is not a Trello export is rejected", async ({ admin: page, project }) => {
  await page.goto(`/p/${project.key}/import`);
  await page.getByRole("radio", { name: "Trello" }).check();
  await page.getByLabel(/pilih berkas/).setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from('{"hello":1}') });
  await expect(page.getByRole("alert").filter({ hasText: "Berkas bukan ekspor papan Trello." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Lanjut" })).toBeDisabled();
});

test("a non-admin cannot open the import wizard", async ({ other: page, project }) => {
  await page.goto(`/p/${project.key}/import`);
  await expect(page.getByText("Anda tidak punya akses")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await page.goto(`/p/${project.key}/settings`);
  await expect(page.getByRole("link", { name: "Impor…" })).toHaveCount(0);
});
