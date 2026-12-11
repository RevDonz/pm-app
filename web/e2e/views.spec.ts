import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createMember, createProject, live, ORIGIN, snapshot, statusNamed, WIDE, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Saved views (spec §5.9): the Tampilan menu, personal and shared views, their
// sync (shared through the project's events, personal through views_changed to
// the owner's tabs only), "Bagikan ke tim", the phone sheet's first row and the
// fallback when the view in use is deleted elsewhere. A is the admin, B a member.

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ project: TestProject; actx: BrowserContext; a: Page; b: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "V"));
    await ctx.close();
  },
  actx: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(ctx);
    await ctx.close();
  },
  a: async ({ actx }, provide) => provide(await actx.newPage()),
  b: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Vina");
});

const search = (p: Page) => p.getByRole("search", { name: "Filter task" });
const count = (p: Page) => search(p).getByTestId("filter-count");
const viewsButton = (p: Page) => search(p).getByRole("button", { name: /^Tampilan: / });

async function seedItems(p: Page, project: TestProject) {
  const snap = await snapshot(p.request, project.id);
  for (const [title, type] of [
    ["Bug satu", "bug"],
    ["Bug dua", "bug"],
    ["Task tiga", "task"],
  ] as const) {
    const res = await p.request.post(`/api/projects/${project.id}/items`, {
      headers: { Origin: ORIGIN },
      data: { title, type, status_id: statusNamed(snap, "To Do").id },
    });
    expect(res.status(), await res.text()).toBe(201);
  }
}

async function apiView(p: Page, project: TestProject, name: string, scope: "personal" | "shared", type = "bug"): Promise<string> {
  const res = await p.request.post(`/api/projects/${project.id}/views`, {
    headers: { Origin: ORIGIN, "X-Client-Mutation-Id": crypto.randomUUID() },
    data: { name, scope, layout: "board", filter: { v: 1, filters: { assignee_ids: [], label_ids: [], type: [type], priority: [], q: "" } } },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).view.id;
}

/** Records, in the page, when a menu row named `name` first shows (Date.now()). */
async function watchRow(p: Page, name: string) {
  await p.evaluate((n) => {
    const w = window as unknown as { __rowAt?: number };
    w.__rowAt = 0;
    const check = () => {
      if (w.__rowAt) return;
      if ([...document.querySelectorAll('[role="menu"] [role="menuitem"]')].some((el) => el.textContent === n)) w.__rowAt = Date.now();
    };
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true, characterData: true });
    check();
  }, name);
}
const rowAt = (p: Page) => p.evaluate(() => (window as unknown as { __rowAt?: number }).__rowAt ?? 0);

async function saveViaDialog(p: Page, name: string, shared: boolean): Promise<{ status: number; at: number }> {
  await viewsButton(p).click();
  await p.getByRole("menuitem", { name: "Simpan tampilan…" }).click();
  const dialog = p.getByRole("dialog", { name: "Simpan tampilan" });
  await dialog.getByLabel("Nama").fill(name);
  const sw = dialog.getByRole("switch", { name: /Bagikan ke semua anggota proyek/ });
  await expect(sw).not.toBeChecked(); // off by default
  if (shared) await sw.check();
  const created = p.waitForResponse((r) => r.url().endsWith("/views") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Simpan", exact: true }).click();
  const res = await created;
  const at = Date.now();
  await expect(dialog).toBeHidden();
  return { status: res.status(), at };
}

test("a shared view reaches another member within 1 s", async ({ a, b, project }) => {
  await seedItems(a, project);
  await Promise.all([a.goto(`/p/${project.key}?type=bug`), b.goto(`/p/${project.key}`)]);
  await Promise.all([live(a), live(b)]);
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");
  await viewsButton(b).click();
  await expect(b.getByRole("menu", { name: "Tampilan" })).toBeVisible();
  await watchRow(b, "Bug tim");

  const { status, at } = await saveViaDialog(a, "Bug tim", true);
  expect(status).toBe(201);
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Bug tim");
  await expect.poll(() => new URL(a.url()).searchParams.get("sv")).not.toBeNull();

  await expect.poll(() => rowAt(b), { timeout: 3_000 }).toBeGreaterThan(0);
  const delay = (await rowAt(b)) - at;
  console.log(`views: B saw the shared view ${delay} ms after A's response`);
  expect(delay).toBeLessThan(1000);
  // It sits under "Tampilan bersama"; picking it applies its filter on B.
  await b.getByRole("group", { name: "Tampilan bersama" }).getByRole("menuitem", { name: "Bug tim", exact: true }).click();
  await expect(count(b)).toHaveText("Menampilkan 2 dari 3 task");
  expect(new URL(b.url()).searchParams.get("type")).toBe("bug");

  // Changed on B: "Diubah", then Kembalikan restores it.
  await search(b).getByRole("searchbox", { name: "Cari task" }).fill("satu");
  await expect(count(b)).toHaveText("Menampilkan 1 dari 3 task");
  await search(b).getByRole("button", { name: "Tampilan Bug tim diubah" }).click();
  await expect(b.getByRole("menuitem", { name: /Simpan perubahan/ })).toContainText("Perubahan berlaku untuk semua anggota.");
  await b.getByRole("menuitem", { name: "Kembalikan" }).click();
  await expect(count(b)).toHaveText("Menampilkan 2 dari 3 task");
  await expect(search(b).getByRole("button", { name: "Tampilan Bug tim diubah" })).toHaveCount(0);
});

test("a personal view reaches the owner's second tab within 1 s and never another member", async ({ a, actx, b, project }) => {
  await seedItems(a, project);
  const a2 = await actx.newPage();
  await Promise.all([a.goto(`/p/${project.key}?type=task`), a2.goto(`/p/${project.key}`), b.goto(`/p/${project.key}`)]);
  await Promise.all([live(a), live(a2), live(b)]);
  for (const p of [a2, b]) {
    await viewsButton(p).click();
    await expect(p.getByRole("menu", { name: "Tampilan" })).toBeVisible();
    await watchRow(p, "Task pribadi");
  }

  const { status, at } = await saveViaDialog(a, "Task pribadi", false);
  expect(status).toBe(201);
  await expect.poll(() => rowAt(a2), { timeout: 3_000 }).toBeGreaterThan(0);
  const delay = (await rowAt(a2)) - at;
  console.log(`views: the owner's second tab saw the personal view ${delay} ms after the response`);
  expect(delay).toBeLessThan(1000);
  await expect(a2.getByRole("group", { name: "Tampilan saya" }).getByRole("menuitem", { name: "Task pribadi", exact: true })).toBeVisible();

  // B never sees it: not in the menu, not through the api.
  await b.waitForTimeout(1500);
  expect(await rowAt(b)).toBe(0);
  const res = await b.request.get(`/api/projects/${project.id}/views?scope=personal`);
  expect(res.status()).toBe(200);
  expect(((await res.json()).views as { name: string }[]).map((v) => v.name)).not.toContain("Task pribadi");
  const snap = (await snapshot(b.request, project.id)) as unknown as { views?: { name: string }[] };
  expect((snap.views ?? []).map((v) => v.name)).not.toContain("Task pribadi");
});

test("Bagikan ke tim makes a shared copy", async ({ a, b, project }) => {
  await seedItems(a, project);
  const mine = await apiView(a, project, "Bug pilihan", "personal");
  await Promise.all([a.goto(`/p/${project.key}`), b.goto(`/p/${project.key}`)]);
  await Promise.all([live(a), live(b)]);

  await viewsButton(a).click();
  await a.getByRole("menuitem", { name: "Pilihan untuk Bug pilihan" }).click();
  const created = a.waitForResponse((r) => r.url().endsWith("/views") && r.request().method() === "POST");
  await a.getByRole("menuitem", { name: "Bagikan ke tim (buat salinan)" }).click();
  expect((await created).status()).toBe(201);
  // The copy is the view in use now; the personal one stays.
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Bug pilihan");
  await expect.poll(() => new URL(a.url()).searchParams.get("sv")).not.toBe(mine);
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");
  await viewsButton(a).click();
  await expect(a.getByRole("group", { name: "Tampilan bersama" }).getByRole("menuitem", { name: "Bug pilihan", exact: true })).toBeVisible();
  await expect(a.getByRole("group", { name: "Tampilan saya" }).getByRole("menuitem", { name: "Bug pilihan", exact: true })).toBeVisible();
  await a.keyboard.press("Escape");

  await viewsButton(b).click();
  await expect(b.getByRole("group", { name: "Tampilan bersama" }).getByRole("menuitem", { name: "Bug pilihan", exact: true })).toBeVisible();
  await expect(b.getByRole("group", { name: "Tampilan saya" })).toHaveCount(0);
});

test("a view in use deleted by someone else falls back to 'Semua task' with 'Tampilan ini sudah dihapus.'", async ({ a, b, project }) => {
  await seedItems(a, project);
  const id = await apiView(a, project, "Akan dihapus", "shared");
  await b.goto(`/p/${project.key}`);
  await live(b);
  await viewsButton(b).click();
  await b.getByRole("menuitem", { name: "Akan dihapus", exact: true }).click();
  await expect(count(b)).toHaveText("Menampilkan 2 dari 3 task");
  await expect(viewsButton(b)).toHaveAccessibleName("Tampilan: Akan dihapus");

  const res = await a.request.delete(`/api/views/${id}`, { headers: { Origin: ORIGIN, "X-Client-Mutation-Id": crypto.randomUUID() } });
  expect(res.status()).toBe(204);
  await expect(search(b).getByRole("status").filter({ hasText: "Tampilan ini sudah dihapus." })).toBeVisible();
  await expect(viewsButton(b)).toHaveAccessibleName("Tampilan: Semua task");
  await expect(count(b)).toHaveText("Menampilkan 3 dari 3 task");
  expect(new URL(b.url()).searchParams.has("sv")).toBe(false);
});

test("390px: 'Tampilan: Semua task' tops the filter sheet", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const p = await ctx.newPage();
    await seedItems(p, project);
    await apiView(p, project, "Bug ponsel", "personal");
    await p.goto(`/p/${project.key}`);
    await search(p).getByRole("button", { name: "Filter", exact: true }).click();
    const sheet = p.getByRole("dialog", { name: "Filter" });
    const views = sheet.getByRole("button", { name: "Tampilan: Semua task" });
    await expect(views).toBeVisible();
    await expect(views).toHaveText(/Tampilan: Semua task/);
    const top = (await views.boundingBox())!;
    expect(top.height).toBeGreaterThanOrEqual(44);
    const first = (await sheet.getByRole("group", { name: "Penerima tugas" }).boundingBox())!;
    expect(top.y).toBeLessThan(first.y);
    // Picking a view from the sheet applies it.
    await views.click();
    await p.getByRole("menuitem", { name: "Bug ponsel", exact: true }).click();
    await expect(sheet.getByRole("button", { name: "Tampilan: Bug ponsel" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Lihat 2 task", exact: true })).toBeVisible();
  } finally {
    await ctx.close();
  }
});
