import { expect, test as base, type APIRequestContext, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createMember, createProject, expectNoPageOverflow, live, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";

// The Halaman tab and its list (spec §5.6.9). A is the admin, B a member.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; b: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "L");
    await provide(project);
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    await withPage(browser, adminState, { viewport: { width: 1440, height: 900 } }, provide);
  },
  b: async ({ browser }, provide) => {
    await withPage(browser, member.state, { viewport: { width: 1440, height: 900 } }, provide);
  },
});

async function withPage(browser: Browser, state: StorageState, opts: BrowserContextOptions, run: (p: Page) => Promise<void>) {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: state, ...opts });
  try {
    await run(await ctx.newPage());
  } finally {
    await ctx.close();
  }
}

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Hana");
});

interface ApiPage {
  id: string;
  title: string;
}
async function apiPage(request: APIRequestContext, projectId: string, title: string, parentId?: string): Promise<ApiPage> {
  const res = await request.post(`/api/projects/${projectId}/pages`, { headers: { Origin: ORIGIN }, data: { title, parent_id: parentId } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).page;
}
async function rename(request: APIRequestContext, id: string, title: string) {
  const res = await request.patch(`/api/pages/${id}`, { headers: { Origin: ORIGIN }, data: { title } });
  expect(res.status(), await res.text()).toBe(200);
}
/** The titles in list order, sub-pages under their page as "  Judul". */
const tree = (p: Page) =>
  p.locator("[data-page-row]").evaluateAll((rows) => rows.map((r) => `${r.closest("ul")!.id.startsWith("sub-halaman") ? "  " : ""}${r.querySelector("a")!.textContent}`));
const row = (p: Page, title: string) => p.locator("[data-page-row]").filter({ has: p.getByRole("link", { name: title, exact: true }) });
const menuOf = (p: Page, title: string) => p.getByRole("button", { name: `Aksi lain untuk ${title}`, exact: true });
const focusIsNowhere = (p: Page) => p.evaluate(() => !document.activeElement || document.activeElement === document.body);
const FAST = { timeout: 1000 };

test("create, rename, sub-page, drag, move and delete: the other browser follows each change < 1 s", async ({ a, b, project }) => {
  await a.goto(`/p/${project.key}`);
  await a.getByRole("navigation", { name: "Bagian proyek" }).getByRole("link", { name: "Halaman" }).click();
  await expect(a.getByText("Belum ada halaman. Tulis catatan rapat, spesifikasi, atau panduan tim di sini.")).toBeVisible();
  await b.goto(`/p/${project.key}/pages`);
  await expect(b.getByText(/^Belum ada halaman/)).toBeVisible();
  await live(a);
  await live(b);

  // Create: the new page opens with the focus in its title.
  await a.getByRole("main").getByRole("button", { name: "Halaman baru" }).click();
  await expect(b.getByRole("link", { name: "Tanpa judul" })).toBeVisible(FAST);
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}/pages/[0-9a-f-]{36}$`));
  await expect(a.getByRole("textbox", { name: "Judul halaman" })).toBeFocused();
  const first = new URL(a.url()).pathname.split("/").at(-1)!;
  await rename(a.request, first, "Notulen rapat");
  await expect(a.getByRole("heading", { name: "Notulen rapat" })).toBeVisible(FAST);
  await expect.poll(() => tree(b), FAST).toEqual(["Notulen rapat"]);

  await apiPage(a.request, project.id, "Spesifikasi");
  await apiPage(a.request, project.id, "Panduan tim");
  await expect.poll(() => tree(a), FAST).toEqual(["Notulen rapat", "Spesifikasi", "Panduan tim"]);

  // A sub-page from ⋯.
  await menuOf(a, "Spesifikasi").click();
  await a.getByRole("menuitem", { name: "Sub-halaman baru" }).click();
  await expect.poll(() => tree(b), FAST).toEqual(["Notulen rapat", "Spesifikasi", "  Tanpa judul", "Panduan tim"]);
  await expect(a.getByRole("textbox", { name: "Judul halaman" })).toBeFocused();
  await rename(a.request, new URL(a.url()).pathname.split("/").at(-1)!, "Alur masuk");
  await expect.poll(() => tree(a), FAST).toEqual(["Notulen rapat", "Spesifikasi", "  Alur masuk", "Panduan tim"]);

  // Drag: a page takes its sub-pages along.
  const from = row(a, "Spesifikasi");
  await from.hover();
  const grip = (await from.locator("[data-page-drag]").boundingBox())!;
  const top = (await row(a, "Notulen rapat").boundingBox())!;
  await a.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await a.mouse.down();
  await a.mouse.move(grip.x + grip.width / 2, grip.y - 10, { steps: 4 });
  await a.mouse.move(grip.x + grip.width / 2, top.y + 10, { steps: 8 });
  await a.mouse.up();
  const dragged = ["Spesifikasi", "  Alur masuk", "Notulen rapat", "Panduan tim"];
  expect(await tree(a)).toEqual(dragged);
  await expect.poll(() => tree(b), FAST).toEqual(dragged);

  // Without dragging, from the keyboard alone: two places up, the menu stays open and follows the row.
  await menuOf(a, "Panduan tim").focus();
  await a.keyboard.press("Enter");
  await expect(a.getByRole("menuitem", { name: "Pindahkan ke…" })).toBeVisible();
  await a.keyboard.type("Naik");
  await expect(a.getByRole("menuitem", { name: "Naikkan" })).toBeFocused();
  await a.keyboard.press("Enter");
  await expect.poll(() => tree(a)).toEqual(["Spesifikasi", "  Alur masuk", "Panduan tim", "Notulen rapat"]);
  await a.keyboard.press("Enter");
  const raised = ["Panduan tim", "Spesifikasi", "  Alur masuk", "Notulen rapat"];
  await expect.poll(() => tree(a)).toEqual(raised);
  await expect(a.getByRole("menuitem", { name: "Naikkan" })).toHaveAttribute("aria-disabled", "true");
  await expect.poll(() => tree(b), FAST).toEqual(raised);
  await expect(a.locator("[data-pages-announce]")).toHaveText("Panduan tim sekarang di posisi 1 dari 3.");
  await a.keyboard.press("Escape");
  await expect(menuOf(a, "Panduan tim")).toBeFocused();

  // Pindahkan ke…, from the keyboard alone.
  await a.keyboard.press("Enter");
  await a.keyboard.type("Pindah");
  await a.keyboard.press("Enter");
  const dialog = a.getByRole("dialog", { name: "Pindahkan ke…" });
  await expect(dialog.getByRole("button", { name: "Spesifikasi" })).toBeFocused(); // past "Tingkat atas", where it is
  await a.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  const moved = ["Spesifikasi", "  Alur masuk", "  Panduan tim", "Notulen rapat"];
  await expect.poll(() => tree(b), FAST).toEqual(moved);
  await expect(menuOf(a, "Panduan tim")).toBeFocused();

  // Hapus takes the sub-pages along; the focus goes to the next row; Urungkan brings them back.
  await menuOf(a, "Spesifikasi").click();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  await a.getByRole("dialog", { name: 'Hapus halaman "Spesifikasi"?' }).getByRole("button", { name: "Hapus" }).click();
  await expect.poll(() => tree(b), FAST).toEqual(["Notulen rapat"]);
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}/pages$`)); // the open page was one of them
  await expect(menuOf(a, "Notulen rapat")).toBeFocused();
  await expect(a.getByRole("link", { name: "Sampah (3)" })).toBeVisible();
  await a.getByRole("button", { name: "Urungkan" }).click();
  await expect.poll(() => tree(b), FAST).toEqual(moved);
  await expect.poll(() => tree(a), FAST).toEqual(moved);
  await expect(a.getByRole("link", { name: /^Sampah/ })).toHaveCount(0);
  expect(await focusIsNowhere(a)).toBe(false);
  await a.reload();
  await expect.poll(() => tree(a)).toEqual(moved);
});

test("a reorder the api refuses goes back with a snackbar", async ({ a, project }) => {
  for (const t of ["Satu", "Dua", "Tiga"]) await apiPage(a.request, project.id, t);
  await a.goto(`/p/${project.key}/pages`);
  await live(a);
  let refuse!: () => void;
  const held = new Promise<void>((r) => (refuse = r));
  await a.route("**/api/pages/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    await held;
    await route.fulfill({ status: 422, json: { error: { code: "invalid_position", message: "Posisi halaman tidak valid." } } });
  });
  await menuOf(a, "Satu").click();
  await a.getByRole("menuitem", { name: "Turunkan" }).click();
  await expect.poll(() => tree(a)).toEqual(["Dua", "Satu", "Tiga"]);
  refuse();
  await expect.poll(() => tree(a)).toEqual(["Satu", "Dua", "Tiga"]);
  await expect(a.locator("[data-snackbar]")).toContainText("Posisi halaman tidak valid.");
});

test("a refused delete of the open page leaves the user on it", async ({ a, project }) => {
  await apiPage(a.request, project.id, "Satu");
  await a.goto(`/p/${project.key}/pages`);
  await a.getByRole("link", { name: "Satu", exact: true }).click();
  await expect(a.getByRole("heading", { name: "Satu" })).toBeVisible();
  const url = a.url();
  await a.route("**/api/pages/*", (route) =>
    route.request().method() === "DELETE" ? route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Tidak boleh." } } }) : route.continue(),
  );
  await menuOf(a, "Satu").click();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  await a.getByRole("dialog").getByRole("button", { name: "Hapus" }).click();
  await expect(a.locator("[data-snackbar]")).toContainText("Tidak boleh.");
  expect(a.url()).toBe(url);
  await expect(a.getByRole("heading", { name: "Satu" })).toBeVisible();
  expect(await tree(a)).toEqual(["Satu"]);
});

test("390 px: a failed snapshot with a page open says so and can be retried", async ({ browser, project }) => {
  await withPage(browser, adminState, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, async (p) => {
    const page = await apiPage(p.request, project.id, "Satu");
    await p.route("**/snapshot", (route) => route.fulfill({ status: 500, json: {} }));
    await p.goto(`/p/${project.key}/pages/${page.id}`);
    await expect(p.getByRole("alert").filter({ hasText: "Halaman tidak bisa dimuat." })).toBeVisible({ timeout: 20_000 });
    await p.unroute("**/snapshot");
    await p.getByRole("button", { name: "Coba lagi" }).tap();
    await expect(p.getByRole("heading", { name: "Satu" })).toBeVisible();
  });
});

test("a member cannot delete someone else's page and reads why; an archived project is read-only", async ({ a, b, project }) => {
  const page = await apiPage(a.request, project.id, "Kebijakan");
  await b.goto(`/p/${project.key}/pages`);
  await menuOf(b, "Kebijakan").click();
  const del = b.getByRole("menuitem", { name: /^Hapus/ });
  await expect(del).toHaveAttribute("aria-disabled", "true");
  await expect(del).toContainText("Hanya pembuat halaman atau admin yang bisa menghapusnya.");
  await b.keyboard.press("Escape");
  await live(b);

  const res = await a.request.post(`/api/projects/${project.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(res.status()).toBe(200);
  await expect(b.getByRole("main").getByRole("button", { name: "Halaman baru" })).toHaveCount(0);
  await expect(menuOf(b, "Kebijakan")).toHaveCount(0);
  await b.getByRole("link", { name: "Kebijakan" }).click();
  await expect(b).toHaveURL(new RegExp(page.id));
  await expect(b.getByRole("heading", { name: "Kebijakan" })).toBeVisible();
});

test("1024 px: an open page has the full width and the list is a drawer", async ({ browser, project }) => {
  await withPage(browser, adminState, { viewport: { width: 1024, height: 768 } }, async (p) => {
    for (const t of ["Satu", "Dua"]) await apiPage(p.request, project.id, t);
    await p.goto(`/p/${project.key}/pages`);
    await p.getByRole("link", { name: "Satu", exact: true }).click();
    await expect(p.getByRole("heading", { name: "Satu" })).toBeVisible();
    await expect(p.locator("[data-page-row]")).toHaveCount(0);
    expect(await focusIsNowhere(p)).toBe(false);
    await p.getByRole("button", { name: "Daftar halaman" }).click();
    const drawer = p.getByRole("dialog", { name: "Daftar halaman" });
    await expect(drawer.getByRole("link", { name: "Satu", exact: true })).toHaveAttribute("aria-current", "page");
    await drawer.getByRole("link", { name: "Dua", exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(p.getByRole("heading", { name: "Dua" })).toBeVisible();
    await expect.poll(() => focusIsNowhere(p)).toBe(false);
    // Made from the drawer: the focus still ends in the new page's title.
    await p.getByRole("button", { name: "Daftar halaman" }).click();
    await drawer.getByRole("button", { name: "Halaman baru" }).click();
    await expect(p.getByRole("textbox", { name: "Judul halaman" })).toBeFocused();
    await expectNoPageOverflow(p);
  });
});

test("390 px: the list and a page are two screens; ⋯ reorders and moves with 44 px targets", async ({ browser, project }) => {
  await withPage(browser, adminState, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, async (p) => {
    await apiPage(p.request, project.id, "x".repeat(200));
    for (const t of ["Dua", "Tiga"]) await apiPage(p.request, project.id, t);
    await p.goto(`/p/${project.key}/pages`);
    await live(p);
    await expect(p.locator("[data-page-drag]").first()).toBeHidden();
    await expectNoPageOverflow(p);
    await menuOf(p, "Tiga").tap();
    for (const name of ["Sub-halaman baru", "Pindahkan ke…", "Naikkan", "Turunkan", "Hapus"]) {
      expect((await p.getByRole("menuitem", { name }).boundingBox())!.height, name).toBeGreaterThanOrEqual(44);
    }
    expect((await menuOf(p, "Dua").boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await p.getByRole("menuitem", { name: "Naikkan" }).tap();
    await expect.poll(async () => (await tree(p)).slice(1)).toEqual(["Tiga", "Dua"]);
    await p.getByRole("menuitem", { name: "Pindahkan ke…" }).tap();
    const sheet = p.getByRole("dialog", { name: "Pindahkan ke…" });
    expect((await sheet.boundingBox())!.width).toBe(390);
    await sheet.getByRole("button", { name: "Dua" }).tap();
    await expect.poll(async () => (await tree(p)).slice(1)).toEqual(["Dua", "  Tiga"]);

    await p.getByRole("link", { name: "Tiga", exact: true }).tap();
    await expect(p.getByRole("heading", { name: "Tiga" })).toBeFocused(); // its link is gone
    await expect(p.locator("[data-page-row]")).toHaveCount(0);
    await p.getByRole("main").getByRole("link", { name: "Halaman", exact: true }).last().tap();
    await expect(p).toHaveURL(new RegExp(`/p/${project.key}/pages$`));
    await expect.poll(async () => (await tree(p)).length).toBe(3);
    await expect(p.getByRole("link", { name: "Tiga", exact: true })).toBeFocused(); // where they were
  });
});
