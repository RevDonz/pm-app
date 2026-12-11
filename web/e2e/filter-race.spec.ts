import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, cardIn, createProject, ORIGIN, snapshot, statusNamed, WIDE, type StorageState, type TestProject } from "./helpers";

// Product bug P1 (Task 14): a filter change made before the filter bar re-renders
// was lost. The bar built the next filter from the one it rendered, and the URL
// reaches it a render later (useSearchParams answers history.replaceState in a
// transition), so "tick a label, type at once" wrote the text without the label.
// These tests act without waiting for the tick to show (no aria-checked /
// toBeChecked wait) and check that both changes end up in the URL and the cards.

const PHONE = { width: 390, height: 844 };

let adminState: StorageState;

const test = base.extend<{ project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "FR"));
    await ctx.close();
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

/**
 * Three tasks of mine; one label. With ?assignee=me all three show; the label
 * keeps "Alpha satu" and "Beta tiga"; the label plus "alpha" keeps only
 * "Alpha satu". A dropped label shows "Alpha dua" too.
 */
async function seed(p: Page, project: TestProject): Promise<string> {
  const meRes = await p.request.get("/api/me");
  expect(meRes.status()).toBe(200);
  const meBody = await meRes.json();
  const me: string = (meBody.user ?? meBody).id;
  const labelRes = await p.request.post(`/api/projects/${project.id}/labels`, { headers: { Origin: ORIGIN }, data: { name: "Pembayaran", color: "#3b82f6" } });
  expect(labelRes.status(), await labelRes.text()).toBeLessThan(300);
  const label: string = (await labelRes.json()).id;
  const todo = statusNamed(await snapshot(p.request, project.id), "To Do").id;
  for (const it of [
    { title: "Alpha satu", label_ids: [label] },
    { title: "Alpha dua", label_ids: [] },
    { title: "Beta tiga", label_ids: [label] },
  ]) {
    const res = await p.request.post(`/api/projects/${project.id}/items`, {
      headers: { Origin: ORIGIN },
      data: { title: it.title, status_id: todo, assignee_ids: [me], label_ids: it.label_ids },
    });
    expect(res.status(), await res.text()).toBe(201);
  }
  return label;
}

const search = (p: Page) => p.getByRole("search", { name: "Filter task" });
const box = (p: Page) => search(p).getByRole("searchbox", { name: "Cari task" });

async function expectUrl(p: Page, label: string) {
  await expect.poll(() => new URL(p.url()).searchParams.get("q")).toBe("alpha");
  const url = new URL(p.url());
  expect(url.searchParams.get("assignee")).toBe("me");
  expect(url.searchParams.get("label")).toBe(label);
}

test.describe("desktop", () => {
  test.use({ viewport: WIDE, storageState: ADMIN_STATE_FILE });

  test("a label ticked and text typed at once both survive", async ({ page, project }) => {
    const label = await seed(page, project);
    await page.goto(`/p/${project.key}?assignee=me`);
    const count = search(page).getByTestId("filter-count");
    await expect(count).toHaveText("Menampilkan 3 dari 3 task");

    await search(page).getByRole("button", { name: "Label", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Pembayaran" }).click();
    await page.keyboard.press("Escape");
    await box(page).fill("alpha"); // no wait for the tick to show

    await expectUrl(page, label);
    await expect(count).toHaveText("Menampilkan 1 dari 3 task");
    await expect(cardIn(page, "To Do", "Alpha satu")).toBeVisible();
    await expect(page.getByRole("link", { name: /Alpha dua|Beta tiga/ })).toHaveCount(0);
    await expect(search(page).getByRole("button", { name: "Label, 1 dipilih" })).toBeVisible();
  });

  test("a label ticked and text typed in the same task (before any re-render) both survive", async ({ page, project }) => {
    const label = await seed(page, project);
    await page.goto(`/p/${project.key}?assignee=me`);
    const count = search(page).getByTestId("filter-count");
    await expect(count).toHaveText("Menampilkan 3 dari 3 task");
    await search(page).getByRole("button", { name: "Label", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Pembayaran" })).toBeVisible();

    // One synchronous run in the page: the URL echo of the tick cannot reach the bar before the keystroke.
    await page.evaluate(() => {
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((el) => el.textContent?.includes("Pembayaran"))!;
      item.click();
      const input = document.querySelector<HTMLInputElement>('[role="search"] input[aria-label="Cari task"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "alpha");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.press("Escape");

    await expectUrl(page, label);
    await expect(count).toHaveText("Menampilkan 1 dari 3 task");
    await expect(cardIn(page, "To Do", "Alpha satu")).toBeVisible();
    await expect(page.getByRole("link", { name: /Alpha dua|Beta tiga/ })).toHaveCount(0);
  });
});

test.describe("phone", () => {
  test.use({ viewport: PHONE, hasTouch: true, isMobile: true, storageState: ADMIN_STATE_FILE });

  test("phone: a label ticked in the sheet and text typed right after closing it both survive", async ({ page, project }) => {
    const label = await seed(page, project);
    await page.goto(`/p/${project.key}?assignee=me`); // phones get the List
    const list = page.getByRole("list", { name: "Daftar task" });
    await expect(list.getByRole("link")).toHaveCount(3);

    await search(page).getByRole("button", { name: /^Filter/ }).click();
    const sheet = page.getByRole("dialog", { name: "Filter" });
    await sheet.getByRole("checkbox", { name: "Pembayaran" }).click(); // click, not check(): no wait for the tick
    await sheet.getByRole("button", { name: /^Lihat \d+ task$/ }).click();
    await box(page).fill("alpha");

    await expectUrl(page, label);
    await expect(list.getByRole("link")).toHaveCount(1);
    await expect(list.getByRole("link", { name: "Alpha satu" })).toBeVisible();
    await expect(search(page).getByRole("button", { name: "Filter, 3 aktif" })).toBeVisible();
  });

  test("phone: a label ticked in the sheet and text typed in the same task both survive", async ({ page, project }) => {
    const label = await seed(page, project);
    await page.goto(`/p/${project.key}?assignee=me`);
    const list = page.getByRole("list", { name: "Daftar task" });
    await expect(list.getByRole("link")).toHaveCount(3);
    await search(page).getByRole("button", { name: /^Filter/ }).click();
    const sheet = page.getByRole("dialog", { name: "Filter" });
    await expect(sheet.getByRole("checkbox", { name: "Pembayaran" })).toBeVisible();

    await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]')!;
      const tick = [...dialog.querySelectorAll("label")].find((l) => l.textContent?.trim() === "Pembayaran")!.querySelector("input")!;
      tick.click();
      const show = [...dialog.querySelectorAll("button")].find((b) => /^Lihat \d+ task$/.test(b.textContent ?? ""))!;
      show.click();
      const input = document.querySelector<HTMLInputElement>('[role="search"] input[aria-label="Cari task"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "alpha");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(sheet).toBeHidden();

    await expectUrl(page, label);
    await expect(list.getByRole("link")).toHaveCount(1);
    await expect(list.getByRole("link", { name: "Alpha satu" })).toBeVisible();
  });
});
