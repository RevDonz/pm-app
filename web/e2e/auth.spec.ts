import { expect, test } from "@playwright/test";

const ADMIN = { email: "admin@e2e.test", password: "rahasia123" };

async function login(page: import("@playwright/test").Page, password = ADMIN.password) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Masuk" }).click();
}

test("login shows error for wrong password", async ({ page }) => {
  await login(page, "salah-total");
  await expect(page.getByText("Email atau password salah")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("login lands on app shell", async ({ page }) => {
  await login(page);
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await expect(page.getByText("Pilih proyek di sidebar")).toBeVisible();
});

test("unauthenticated visit redirects to login with next", async ({ page }) => {
  await page.goto("/?x=1");
  await expect(page).toHaveURL(/\/login\?next=%2F%3Fx%3D1/);
});

test("login honours a safe next and ignores an external one", async ({ page }) => {
  await page.goto("/login?next=//evil.example");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  expect(new URL(page.url()).hostname).toBe("localhost");
});

test("logout returns to login", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "Menu pengguna" }).click();
  await page.getByRole("menuitem", { name: "Keluar" }).click();
  await expect(page).toHaveURL(/\/login$/); // no ?next
  await page.goto("/");
  await expect(page).toHaveURL(/\/login/);
});

test("failed logout stays on the page with an error", async ({ page }) => {
  await login(page);
  await page.route("**/api/auth/logout", (r) => r.abort());
  await page.getByRole("button", { name: "Menu pengguna" }).click();
  await page.getByRole("menuitem", { name: "Keluar" }).click();
  await expect(page.getByText("Tidak dapat terhubung ke server")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
});

test("invalid invite token shows the invalid message", async ({ page }) => {
  await page.goto("/invite/token-tidak-ada");
  await expect(page.getByText("Undangan tidak berlaku atau sudah kedaluwarsa")).toBeVisible();
});

test("password reset request always shows the neutral message", async ({ page }) => {
  await page.goto("/reset-password");
  await page.getByLabel("Email").fill("tidak-ada@e2e.test");
  await page.getByRole("button", { name: "Kirim tautan" }).click();
  await expect(page.getByText("Jika email terdaftar, kami sudah mengirim tautan atur ulang.")).toBeVisible();
});

test("mobile: sidebar becomes a drawer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await login(page);
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeHidden();
  await page.getByRole("button", { name: "Buka menu" }).click();
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await page.getByRole("button", { name: "Tutup menu" }).click();
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeHidden();
  await page.getByRole("button", { name: "Buka menu" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeHidden();
});

for (const scheme of ["light", "dark"] as const) {
  test(`auth pages follow the OS (${scheme}) and the card has a real shadow`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/login");
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    const shadow = await page
      .getByRole("heading", { name: "Masuk" })
      .evaluate((el) => getComputedStyle(el.closest("div.shadow-card")!).boxShadow);
    expect(shadow).not.toBe("none");
    const border = await page
      .getByLabel("Email")
      .evaluate((el) => getComputedStyle(el).borderTopColor);
    expect(border).toBe(scheme === "light" ? "rgb(138, 141, 168)" : "rgb(110, 113, 144)");
  });
}
