import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, live, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";
import { ENABLED_LAYOUTS, LAYOUT_META } from "../src/lib/layouts";

// Project header (spec §5.4), archived projects and the two new settings sections (spec §5.3).
// A is the admin (cookies from global-setup), B a member invited through Mailpit.
let adminState: StorageState;
let member: E2EUser;

const ARCHIVED_TEXT = "Proyek ini diarsipkan. Admin bisa memulihkannya.";

const test = base.extend<{ a: Page; b: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "H");
    await provide(project);
    // Never leave an archived project behind: other specs read the sidebar.
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1280, height: 800 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1280, height: 800 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Hana");
});

const tabs = (p: Page) => p.getByRole("navigation", { name: "Bagian proyek" });
const banner = (p: Page) => p.getByTestId("project-archived-banner");
const sidebar = (p: Page) => p.getByRole("navigation", { name: "Navigasi utama" });

test("one settings icon; the view toggle is the last toolbar control", async ({ a, project }) => {
  for (const width of [1440, 1024]) {
    await a.setViewportSize({ width, height: 800 });
    await a.goto(`/p/${project.key}`);
    await expect(a.getByRole("heading", { level: 1 })).toContainText(project.name);
    await expect(a.getByRole("link", { name: "Pengaturan proyek" })).toHaveCount(1);

    // Row 2: the seven tabs, underlined, 40 px high; Task is current.
    await expect(tabs(a).getByRole("link")).toHaveText(["Task", "Siklus", "Modul", "Intake", "Halaman", "Analitik", "Arsip"]);
    await expect(tabs(a).getByRole("link", { name: "Task" })).toHaveAttribute("aria-current", "page");
    expect((await tabs(a).getByRole("list").boundingBox())!.height).toBe(40);

    // Row 3: the toolbar; its last control is the layout switcher (Tata letak), at the right edge.
    const toolbar = a.getByRole("search", { name: "Filter task" });
    const toggle = a.getByRole("navigation", { name: "Tata letak" });
    await expect(toolbar.getByRole("navigation", { name: "Tata letak" })).toBeVisible();
    const last = await toolbar.evaluate((el) => {
      const controls = [...el.querySelectorAll<HTMLElement>("a, button, input, select")].filter((c) => c.offsetParent !== null);
      return controls.at(-1)?.textContent;
    });
    expect(last).toBe(LAYOUT_META[ENABLED_LAYOUTS[ENABLED_LAYOUTS.length - 1]].label);
    const bar = (await toolbar.boundingBox())!;
    const box = (await toggle.boundingBox())!;
    expect(Math.abs(box.x + box.width - (bar.x + bar.width)), `${width}px: the toggle ends at the toolbar's right edge`).toBeLessThanOrEqual(1);
    const rights = await toolbar.evaluate((el) =>
      [...el.querySelectorAll<HTMLElement>("a, button, input, select")].filter((c) => c.offsetParent !== null).map((c) => c.getBoundingClientRect().right),
    );
    expect(Math.max(...rights)).toBeLessThanOrEqual(box.x + box.width + 0.5);
    await expectNoPageOverflow(a);
  }

  // The view switch still works from the toolbar.
  await a.getByRole("navigation", { name: "Tata letak" }).getByRole("link", { name: "Daftar" }).click();
  await expect(a).toHaveURL(/view=list/);
  // ⚙ opens the settings, under the same header; no tab is current there, the ⚙ link is.
  await a.getByRole("link", { name: "Pengaturan proyek" }).click();
  await expect(a.getByRole("heading", { name: "Pengaturan proyek", level: 2 })).toBeVisible();
  await expect(a.getByRole("link", { name: "Pengaturan proyek" })).toHaveAttribute("aria-current", "page");
  await expect(tabs(a).locator("[aria-current=page]")).toHaveCount(0);
  await tabs(a).getByRole("link", { name: "Task" }).click();
  await expect(a.getByRole("search", { name: "Filter task" })).toBeVisible();
});

/** Analitik (3a T15) joins the row at the 3b merge: until then a copy of a tab stands in, so the row is measured with all seven. */
async function withAnalitik(p: Page) {
  await tabs(p).getByRole("list").evaluate((ul) => {
    if (ul.textContent?.includes("Analitik")) return;
    const li = ul.children[1].cloneNode(true) as HTMLElement;
    li.querySelector("a")!.textContent = "Analitik";
    ul.insertBefore(li, ul.lastElementChild);
  });
}

test("768 px: all seven tabs fit, the Intake badge included", async ({ a, project }) => {
  for (let i = 0; i < 12; i++) {
    const res = await a.request.post(`/api/projects/${project.id}/items`, { headers: { Origin: ORIGIN }, data: { title: `Permintaan ${i}`, intake: true } });
    expect(res.status()).toBe(201);
  }
  await a.setViewportSize({ width: 768, height: 900 });
  await a.goto(`/p/${project.key}/pages`);
  await expect(tabs(a).getByRole("link", { name: "Intake, 12 menunggu" })).toBeVisible();
  await withAnalitik(a);
  await expect(tabs(a).getByRole("link")).toHaveCount(7);
  await a.evaluate(() => document.fonts.ready);
  const m = await tabs(a).getByRole("list").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, right: el.lastElementChild!.getBoundingClientRect().right, edge: el.getBoundingClientRect().right }));
  expect(m.sw).toBeLessThanOrEqual(m.cw);
  expect(m.right).toBeLessThanOrEqual(m.edge);
});

test.describe("phone", () => {
  test("390px: tabs scroll sideways and are 44 px high", async ({ browser, project }) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const p = await ctx.newPage();
    try {
      await p.goto(`/p/${project.key}`);
      const list = tabs(p).getByRole("list");
      await expect(tabs(p).getByRole("link")).toHaveCount(6);
      expect((await list.boundingBox())!.height).toBe(44);
      for (const link of await tabs(p).getByRole("link").all()) expect((await link.boundingBox())!.height).toBe(44);

      // One line that scrolls sideways (not wrapping), inside the page: the page itself never scrolls sideways.
      const m = await list.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, overflow: getComputedStyle(el).overflowX }));
      expect(m.overflow).toBe("auto");
      expect(m.sw, "the chips are wider than the screen").toBeGreaterThan(m.cw);
      const tops = await tabs(p).getByRole("link").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect(new Set(tops).size).toBe(1);
      await expectNoPageOverflow(p);
      const arsip = tabs(p).getByRole("link", { name: "Arsip" });
      await expect(arsip).not.toBeInViewport({ ratio: 1 });
      await list.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
      await expect(arsip).toBeInViewport({ ratio: 1 });

      // The layout switcher (one menu button) is the last control of the phone toolbar too.
      const toolbar = p.getByRole("search", { name: "Filter task" });
      await expect(toolbar.getByRole("navigation", { name: "Tata letak" })).toBeVisible();
      const toggle = (await toolbar.getByRole("navigation", { name: "Tata letak" }).boundingBox())!;
      const bar = (await toolbar.boundingBox())!;
      expect(Math.abs(toggle.x + toggle.width - (bar.x + bar.width))).toBeLessThanOrEqual(1);
      await expectNoPageOverflow(p);
    } finally {
      await ctx.close();
    }
  });
});

/**
 * Records, for the whole tab (sessionStorage survives reloads), whether "Proyek tidak ditemukan" was ever on
 * screen: archiving and restoring move the project between two lists, and the page must not flash it.
 */
async function watchNotFound(p: Page): Promise<void> {
  await p.addInitScript(() => {
    if (sessionStorage.getItem("nf") === null) sessionStorage.setItem("nf", "0");
    const check = () => {
      if (document.body?.textContent?.includes("Proyek tidak ditemukan")) sessionStorage.setItem("nf", "1");
    };
    new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true });
  });
}
const sawNotFound = (p: Page) => p.evaluate(() => sessionStorage.getItem("nf"));

test("archive a project: banner, sidebar group 'Diarsipkan (1)', restore", async ({ a, b, project }) => {
  await createItem(a.request, project.id, "Kartu lama");
  await watchNotFound(a);
  await watchNotFound(b);
  const card = b.getByRole("link", { name: /Kartu lama/ });
  await b.goto(`/p/${project.key}`);
  await expect(b.getByRole("combobox", { name: "Tambah task di To Do" })).toBeVisible();
  await expect(card).toHaveAttribute("aria-roledescription", /.+/); // a card can be dragged
  await live(b);

  await a.goto(`/p/${project.key}/settings`);
  await live(a);
  const zone = a.getByRole("region", { name: "Zona berbahaya" });
  await zone.getByRole("button", { name: "Arsipkan proyek" }).click();
  const dialog = a.getByRole("dialog", { name: `Arsipkan proyek ${project.name}?` });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Proyek disembunyikan dari sidebar dan tidak bisa diubah. Pemohon tetap bisa membalas lewat tautannya. Admin bisa memulihkannya kapan saja.",
  );
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(dialog).toBeHidden();
  await expect(banner(a)).toHaveCount(0);

  await zone.getByRole("button", { name: "Arsipkan proyek" }).click();
  const answered = a.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}/archive`) && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Arsipkan proyek" }).click();
  expect((await answered).status()).toBe(200);
  // The second browser sees it within 1 s; a member reads why, and cannot restore.
  await expect(banner(b)).toContainText("Proyek ini diarsipkan.", { timeout: 1000 });
  await expect(banner(b)).toContainText("Task tidak bisa ditambah atau diubah sampai admin memulihkannya.");
  await expect(banner(b).getByRole("button", { name: "Pulihkan" })).toHaveCount(0);
  // The board offers no write: no quick add, and the card is no drag handle any more.
  await expect(b.getByRole("combobox", { name: /^Tambah task/ })).toHaveCount(0);
  await expect(card).toBeVisible();
  expect(await card.getAttribute("aria-roledescription")).toBeNull();

  await expect(dialog).toBeHidden();
  await expect(banner(a)).toContainText("Proyek ini diarsipkan.");
  await expect(banner(a)).not.toContainText("Task tidak bisa ditambah"); // the admin gets Pulihkan instead
  // Gone from the projects list; in the closed "Diarsipkan (1)" group at the bottom instead.
  await expect(sidebar(a).getByRole("region", { name: "Proyek", exact: true }).getByRole("link", { name: new RegExp(project.name) })).toHaveCount(0);
  const group = sidebar(a).getByRole("button", { name: "Diarsipkan (1)" });
  await expect(group).toBeVisible();
  // Open: the page is that project; it collapses and opens again on demand.
  await expect(group).toHaveAttribute("aria-expanded", "true");
  await group.click();
  await expect(group).toHaveAttribute("aria-expanded", "false");
  await expect(sidebar(a).getByRole("link", { name: new RegExp(project.name) })).toBeHidden();
  await group.click();
  await expect(sidebar(a).getByRole("link", { name: new RegExp(project.name) })).toBeVisible();

  // The list view has no quick add either; the archived project still opens from a fresh load (?archived=1).
  await b.goto(`/p/${project.key}?view=list`);
  await expect(banner(b)).toBeVisible();
  await expect(b.getByRole("heading", { level: 1 })).toContainText(project.name);
  await expect(b.getByText("Kartu lama")).toBeVisible();
  await expect(b.getByRole("combobox", { name: /^Tambah task/ })).toHaveCount(0);

  // A write the page still offers (a label: anyone may manage them) is refused with the server's own message.
  await b.goto(`/p/${project.key}/settings`);
  await b.getByLabel("Nama label").fill("Tidak boleh");
  await b.getByRole("button", { name: "Tambah label" }).click();
  await expect(b.locator("p[role=alert]")).toContainText(ARCHIVED_TEXT);

  // Restore from the banner: the banner leaves both browsers, the project returns to the list, the group goes.
  await b.goto(`/p/${project.key}`);
  await expect(banner(b)).toBeVisible();
  await live(b);
  await a.goto(`/p/${project.key}`);
  await banner(a).getByRole("button", { name: "Pulihkan" }).click();
  await expect(banner(a)).toHaveCount(0);
  await expect(banner(b)).toHaveCount(0, { timeout: 1000 });
  await expect(sidebar(a).getByRole("button", { name: /^Diarsipkan/ })).toHaveCount(0);
  await expect(sidebar(a).getByRole("link", { name: new RegExp(project.name) })).toBeVisible();
  await expect(b.getByRole("button", { name: /^Diarsipkan/ })).toHaveCount(0);
  // Writable again: the quick add is back and the card can be dragged.
  const input = b.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Boleh lagi");
  await input.press("Enter");
  await expect(b.getByRole("link", { name: /Boleh lagi/ })).toBeVisible();
  await expect(card).toHaveAttribute("aria-roledescription", /.+/);

  // Neither tab ever showed "Proyek tidak ditemukan" on the way.
  expect(await sawNotFound(a)).toBe("0");
  expect(await sawNotFound(b)).toBe("0");
});

test("auto-archive select saves and survives reload", async ({ a, b, project }) => {
  await a.goto(`/p/${project.key}/settings`);
  const select = a.getByRole("combobox", { name: "Arsip otomatis" });
  await expect(select).toHaveValue("");
  await expect(select.locator("option")).toHaveText(["Mati (bawaan)", "Setelah 7 hari", "14 hari", "30 hari", "60 hari", "90 hari"]);
  await expect(a.getByText("Task berkategori Selesai dan Dibatalkan diarsipkan otomatis setelah sekian hari tanpa perubahan status. Task yang dipulihkan dihitung ulang dari saat dipulihkan.")).toBeVisible();

  await select.selectOption({ label: "30 hari" });
  const section = a.getByRole("region", { name: "Arsip otomatis" });
  await section.getByRole("button", { name: "Simpan" }).click();
  await expect(section.getByRole("status")).toHaveText("Tersimpan");
  await a.reload();
  await expect(a.getByRole("combobox", { name: "Arsip otomatis" })).toHaveValue("30");

  // A member reads it, without a control.
  await b.goto(`/p/${project.key}/settings`);
  const read = b.getByRole("region", { name: "Arsip otomatis" });
  await expect(read).toContainText("30 hari");
  await expect(read.getByRole("combobox")).toHaveCount(0);
  await expect(b.getByRole("region", { name: "Zona berbahaya" })).toHaveCount(0);

  // Back to off.
  await a.getByRole("combobox", { name: "Arsip otomatis" }).selectOption({ label: "Mati (bawaan)" });
  await section.getByRole("button", { name: "Simpan" }).click();
  await expect(section.getByRole("status")).toHaveText("Tersimpan");
  await a.reload();
  await expect(a.getByRole("combobox", { name: "Arsip otomatis" })).toHaveValue("");
});
