import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createProject, ORIGIN, type StorageState, type TestProject } from "./helpers";

// The open page as Markdown, as plain text and on paper (⋯ menu). window.print() is replaced: a headless browser
// has no dialog, what would be printed is read under print media.
let adminState: StorageState;

async function withPage(state: StorageState, browser: import("@playwright/test").Browser, options: object, provide: (p: Page) => Promise<void>) {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: state, ...options });
  await ctx.addInitScript(() => {
    window.print = () => void (document.documentElement.dataset.printed = "1");
  });
  await provide(await ctx.newPage());
  await ctx.close();
}

const test = base.extend<{ a: Page; phone: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "X");
    await provide(project);
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
    await ctx.close();
  },
  a: async ({ browser }, provide) => withPage(adminState, browser, { viewport: { width: 1440, height: 900 }, colorScheme: "dark" }, provide),
  phone: async ({ browser }, provide) => withPage(adminState, browser, { viewport: { width: 390, height: 844 }, hasTouch: true }, provide),
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const body = (p: Page) => p.getByRole("textbox", { name: "Isi halaman" });

async function open(page: Page, project: TestProject, title: string) {
  const res = await page.request.post(`/api/projects/${project.id}/pages`, { headers: { Origin: ORIGIN }, data: { title } });
  expect(res.status(), await res.text()).toBe(201);
  await page.goto(`/p/${project.key}/pages/${(await res.json()).page.id}`);
  await expect(body(page)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  await body(page).click();
}

async function choose(page: Page, item: string) {
  await page.getByRole("button", { name: "Aksi halaman" }).click();
  await page.getByRole("menuitem", { name: "Ekspor" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

async function download(page: Page, item: string): Promise<{ name: string; text: string }> {
  const [file] = await Promise.all([page.waitForEvent("download"), choose(page, item)]);
  return { name: file.suggestedFilename(), text: readFileSync(await file.path(), "utf8") };
}

test("download Markdown and text: what is on screen, plain text stays plain", async ({ a, project }) => {
  await open(a, project, "Rapat: Q1/Q2");
  const k = a.keyboard;
  await k.type("## Agenda");
  await k.press("Enter");
  await k.type("2 < 3 & <script>alert(1)</script>");
  await k.press("Enter");
  await k.type("- satu");
  await k.press("Enter");
  await k.type("dua");
  await k.press("Enter");
  await k.press("Enter");
  await k.type("[x] beres");
  await k.press("Enter");
  await k.press("Enter");
  await k.type("``` ");
  await k.type("a *b* ``` c");
  await k.press("Control+Enter");
  await k.type("lihat https://example.com/x lalu selesai");

  // At once: nothing of this has to be saved first.
  const md = await download(a, "Markdown (.md)");
  expect(md.name).toBe("Rapat Q1 Q2.md");
  expect(md.text.startsWith("# Rapat: Q1/Q2\n\n## Agenda\n\n")).toBe(true);
  expect(md.text).toContain("2 \\< 3 \\& \\<script\\>alert(1)\\</script\\>");
  expect(md.text).toContain("- satu\n- dua");
  // A second list right after the first: the other marker, or they would be one.
  expect(md.text).toContain("* [x] beres");
  expect(md.text).toContain("````\na *b* ``` c\n````");
  expect(md.text).toContain("[https://example.com/x](https://example.com/x)");

  const txt = await download(a, "Teks (.txt)");
  expect(txt.name).toBe("Rapat Q1 Q2.txt");
  expect(txt.text.startsWith("Rapat: Q1/Q2\n\nAgenda\n2 < 3 & <script>alert(1)</script>\n")).toBe(true);
  expect(txt.text).toContain("- satu\n- dua\n[x] beres\na *b* ``` c\nlihat https://example.com/x lalu selesai\n");
  expect(txt.text).not.toContain("(https://example.com/x)");
});

test("print: only the title and the text, in light colours, nothing cut off", async ({ a, project }) => {
  await open(a, project, "Untuk dicetak");
  await a.keyboard.type("``` ");
  await a.keyboard.type(`const panjang = "${"x".repeat(300)}";`);
  await a.keyboard.press("Control+Enter");
  await a.keyboard.type(`kata${"y".repeat(300)}`);

  const copy = a.locator("body > [data-print-root]");
  await choose(a, "PDF (cetak)");
  await expect(a.locator("html")).toHaveAttribute("data-printed", "1");
  await expect(copy).toBeHidden(); // on screen all stays as it was

  await a.emulateMedia({ media: "print" });
  await expect(copy).toBeVisible();
  await expect(copy.getByRole("heading", { level: 1 })).toHaveText("Untuk dicetak");
  await expect(copy).toContainText("const panjang");
  for (const chrome of ["aside", "[data-page-title]", "[data-page-actions]", "[data-editor-status]", '[role="toolbar"]', '[role="textbox"]'])
    await expect(a.locator(chrome).first()).toBeHidden();
  expect(await a.evaluate(() => [...document.body.children].filter((e) => getComputedStyle(e).display !== "none").length)).toBe(1);
  await expect(copy.getByRole("heading", { level: 1 })).toHaveCSS("color", "rgb(31, 33, 64)");
  await expect(a.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  for (const part of [copy, copy.locator("pre")]) expect(await part.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);

  await a.emulateMedia({ media: "screen" });
  await expect(copy).toBeHidden();
  await expect(body(a)).toBeVisible();

  // Leaving the page takes the copy away: other screens print as before.
  await a.locator('aside a[href="/inbox"]').first().click();
  await expect(copy).toHaveCount(0);
});

test("a phone: the export entries are in the menu and download", async ({ phone, project }) => {
  await open(phone, project, "Dari ponsel");
  await phone.keyboard.type("halo");
  await phone.getByRole("button", { name: "Aksi halaman" }).tap();
  for (const name of ["Markdown (.md)", "Teks (.txt)", "PDF (cetak)"]) await expect(phone.getByRole("menuitem", { name })).toBeInViewport();
  const [file] = await Promise.all([phone.waitForEvent("download"), phone.getByRole("menuitem", { name: "Teks (.txt)" }).tap()]);
  expect(readFileSync(await file.path(), "utf8")).toBe("Dari ponsel\n\nhalo\n");
});
