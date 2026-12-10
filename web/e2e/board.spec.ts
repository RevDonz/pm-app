import { expect, test as base, type Page } from "@playwright/test";

const ADMIN = { email: "admin@e2e.test", password: "rahasia123" };
const ORIGIN = "http://localhost:8780";

// Log in once per file: the server rate-limits logins (10/min per IP+email).
let session: Awaited<ReturnType<import("@playwright/test").BrowserContext["storageState"]>>;

const test = base.extend({
  storageState: async ({}, provide) => {
    await provide(session);
  },
});

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: "http://localhost:8780" });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  session = await ctx.storageState();
  await ctx.close();
});

/** A fresh project per test, so specs never depend on each other. */
async function newProject(page: Page): Promise<string> {
  const key = "B" + Math.random().toString(36).slice(2, 8).toUpperCase().replace(/[^A-Z0-9]/g, "X");
  const res = await page.request.post("/api/projects", {
    headers: { Origin: ORIGIN },
    data: { name: `Papan ${key}`, key, emoji: "🧪", is_private: false },
  });
  expect(res.status()).toBe(201);
  return key;
}

test("quick add creates card in under 10s", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);

  await expect(page.getByText("Belum ada task. Ketik judul lalu Enter untuk mulai ✨")).toBeVisible();
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Invoice ganda QRIS !bug #tinggi");
  await input.press("Enter");

  const card = page.getByRole("link", { name: /Invoice ganda QRIS/ });
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card).toContainText("Bug");
  await expect(card).toContainText("Tinggi");
  await expect(card).toContainText(`${key}-1`);
  await expect(card).toHaveAttribute("href", new RegExp(`item=${key}-1$`));
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  // The empty-project hint goes away.
  await expect(page.getByText("Belum ada task. Ketik judul")).toBeHidden();
});

test("no quick add on Menunggu Konfirmasi, Done, Dibatalkan columns", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);

  for (const name of ["Backlog", "To Do", "In Progress", "In Review"]) {
    await expect(page.getByRole("combobox", { name: `Tambah task di ${name}` })).toBeVisible();
  }
  for (const name of ["Menunggu Konfirmasi", "Done", "Dibatalkan"]) {
    await expect(page.getByRole("heading", { name: new RegExp(name) })).toBeVisible();
    await expect(page.getByRole("combobox", { name: `Tambah task di ${name}` })).toHaveCount(0);
  }
  // Dibatalkan is collapsed until toggled.
  await expect(page.getByRole("button", { name: /Dibatalkan/ })).toHaveAttribute("aria-expanded", "false");
});

test("list view shows same items", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);

  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  for (const title of ["Satu tugas", "Dua tugas"]) {
    await input.fill(title);
    await input.press("Enter");
    await expect(page.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  }

  await page.getByRole("link", { name: "Daftar" }).click();
  await expect(page).toHaveURL(/view=list/);
  const table = page.getByRole("table", { name: "Daftar task" });
  await expect(table.getByRole("row", { name: /Satu tugas/ })).toContainText(`${key}-1`);
  await expect(table.getByRole("row", { name: /Dua tugas/ })).toContainText("To Do");
  await expect(table.getByRole("row")).toHaveCount(3); // header + 2

  // Quick add on top of the list, and sorting by title.
  await page.getByRole("combobox", { name: "Tambah task" }).fill("Tiga tugas");
  await page.getByRole("combobox", { name: "Tambah task" }).press("Enter");
  await expect(table.getByRole("row", { name: /Tiga tugas/ })).toBeVisible();
  await page.getByRole("button", { name: "Judul" }).click();
  await expect(page.getByRole("columnheader", { name: "Judul" })).toHaveAttribute("aria-sort", "ascending");
  await expect(table.getByRole("row").nth(1)).toContainText("Dua tugas");
});

test("N focuses the To Do quick add but not while typing", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const todo = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await expect(todo).toBeVisible();
  await page.keyboard.press("n");
  await expect(todo).toBeFocused();
  await expect(todo).toHaveValue(""); // the key itself was not typed
  await todo.fill("pernah");
  await page.keyboard.press("n");
  await expect(todo).toHaveValue("pernahn");
});

test("an invalid requester email is reported and the text is kept", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Cek tagihan req:bukan-email");
  await input.press("Enter");
  await expect(page.getByText("Format email pemohon tidak valid")).toBeVisible();
  await expect(input).toHaveValue("Cek tagihan req:bukan-email");
  await expect(page.getByRole("link", { name: /Cek tagihan/ })).toHaveCount(0);

  await input.fill("Cek tagihan req: Sari@Kantor.ID");
  await input.press("Enter");
  const card = page.getByRole("link", { name: /Cek tagihan/ });
  await expect(card).toContainText("✉️ sari");
  await expect(input).toHaveValue("");
});

test("unknown project key shows not found", async ({ page }) => {
  await page.goto("/p/TIDAKADA");
  await expect(page.getByText("Proyek tidak ditemukan")).toBeVisible();
  await page.goto("/p/%E0%A4"); // malformed escape must not crash the page
  await expect(page.getByText("Proyek tidak ditemukan")).toBeVisible();
});
