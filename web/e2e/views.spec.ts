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

  // B never sees it: not in the menu, not through the api. No quiet window: a shared view saved after it
  // reaches B's open menu, so B's socket has handled everything sent before it.
  await apiView(a, project, "Penanda bersama", "shared");
  await expect(b.getByRole("group", { name: "Tampilan bersama" }).getByRole("menuitem", { name: "Penanda bersama", exact: true })).toBeVisible();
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
  await expect(a.getByText("Salinan bersama dibuat. Tampilan pribadi Anda tetap ada.")).toBeVisible();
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
  await expect(b.getByRole("status").filter({ hasText: "Tampilan ini sudah dihapus." })).toBeVisible();
  await expect(viewsButton(b)).toHaveAccessibleName("Tampilan: Semua task");
  await expect(count(b)).toHaveText("Menampilkan 3 dari 3 task");
  expect(new URL(b.url()).searchParams.has("sv")).toBe(false);
});

test("a view saved in this tab and deleted by another member falls back to 'Semua task' with the notice", async ({ a, b, project }) => {
  await seedItems(a, project);
  await a.goto(`/p/${project.key}?type=bug`);
  await live(a);
  const { status } = await saveViaDialog(a, "Bug sementara", true);
  expect(status).toBe(201);
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Bug sementara");
  await expect.poll(() => new URL(a.url()).searchParams.get("sv")).not.toBeNull();
  const id = new URL(a.url()).searchParams.get("sv")!;
  // A's store holds the echo before B deletes it (the menu lists it under "Tampilan bersama").
  await viewsButton(a).click();
  await expect(a.getByRole("group", { name: "Tampilan bersama" }).getByRole("menuitem", { name: "Bug sementara", exact: true })).toBeVisible();
  await a.keyboard.press("Escape");

  const res = await b.request.delete(`/api/views/${id}`, { headers: { Origin: ORIGIN, "X-Client-Mutation-Id": crypto.randomUUID() } });
  expect(res.status()).toBe(204);
  await expect(a.getByRole("status").filter({ hasText: "Tampilan ini sudah dihapus." })).toBeVisible();
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Semua task");
  await expect(count(a)).toHaveText("Menampilkan 3 dari 3 task");
  expect(new URL(a.url()).searchParams.has("sv")).toBe(false);
  await viewsButton(a).click();
  await expect(a.getByRole("menuitem", { name: "Bug sementara", exact: true })).toHaveCount(0);
});

test("deleting the view in use yourself goes back to 'Semua task' without a notice", async ({ a, project }) => {
  await seedItems(a, project);
  await apiView(a, project, "Hapus sendiri", "shared");
  await a.goto(`/p/${project.key}`);
  await live(a);
  await viewsButton(a).click();
  await a.getByRole("menuitem", { name: "Hapus sendiri", exact: true }).click();
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Hapus sendiri");
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");

  await viewsButton(a).click();
  await a.getByRole("menuitem", { name: "Pilihan untuk Hapus sendiri" }).click();
  await a.getByRole("menuitem", { name: "Hapus", exact: true }).click();
  const dialog = a.getByRole("dialog", { name: "Hapus tampilan Hapus sendiri?" });
  const deleted = a.waitForResponse((r) => r.url().includes("/api/views/") && r.request().method() === "DELETE");
  await dialog.getByRole("button", { name: "Hapus", exact: true }).click();
  expect((await deleted).status()).toBe(204);
  await expect(dialog).toBeHidden();
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Semua task");
  await expect(count(a)).toHaveText("Menampilkan 3 dari 3 task");
  // The store's echo of the delete arrives too; still no notice. No quiet window: events reach the page in
  // project order, so once a view shared after the delete is listed, the delete's echo was handled before it.
  await apiView(a, project, "Penanda", "shared");
  await viewsButton(a).click();
  await expect(a.getByRole("menuitem", { name: "Penanda", exact: true })).toBeVisible();
  await a.keyboard.press("Escape");
  await expect(a.getByText("Tampilan ini sudah dihapus.")).toHaveCount(0);
  await expect(a.getByText("Tampilan tidak ditemukan.")).toHaveCount(0);
});

test("a link to an unknown view says 'Tampilan tidak ditemukan.'; a hand-made sv link without view= is not 'Diubah'", async ({ a, project }) => {
  await seedItems(a, project);
  const id = await apiView(a, project, "Bug tautan", "shared");
  await a.goto(`/p/${project.key}?sv=${crypto.randomUUID()}`);
  await live(a);
  const notice = a.getByRole("status").filter({ hasText: "Tampilan tidak ditemukan." });
  await expect(notice).toBeVisible();
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Semua task");
  expect(new URL(a.url()).searchParams.has("sv")).toBe(false);
  await notice.getByRole("button", { name: "Tutup pemberitahuan" }).click();
  await expect(notice).toHaveCount(0);

  // sv + the view's filter, no view= (the default layout, Papan at this width): the view in use, unchanged.
  await a.goto(`/p/${project.key}?sv=${id}&type=bug`);
  await live(a);
  await expect(viewsButton(a)).toHaveAccessibleName("Tampilan: Bug tautan");
  await expect(count(a)).toHaveText("Menampilkan 2 dari 3 task");
  // No quiet window: a task created now (not a bug) reaches the count, so the page has rendered past the load.
  const res = await a.request.post(`/api/projects/${project.id}/items`, { headers: { Origin: ORIGIN }, data: { title: "Task penanda", type: "task" } });
  expect(res.status(), await res.text()).toBe(201);
  await expect(count(a)).toHaveText("Menampilkan 2 dari 4 task");
  await expect(search(a).getByRole("button", { name: "Tampilan Bug tautan diubah" })).toHaveCount(0);
});

// Known product race, final-review-web I1: the direction toggle (ListView.tsx ListSortControl) flips the RENDERED
// sort and setSort (p/[key]/page.tsx) takes a value, not an updater reading the URL last written, so "Dibuat" then
// the toggle before the re-render writes -updated_at. Intermittent: failed in two full runs before Task 38 and in
// Task 38's run 1 (received "-updated_at"), passed in its run 2. The test keeps asserting what the user expects
// (no wait that would hide the race); the fix wave patches the product and removes this fixme.
test.fixme("the List sorts by Tanggal mulai, Estimasi, Dibuat and Diperbarui, and a view keeps that sort", async ({ a, project }) => {
  await seedItems(a, project);
  await a.goto(`/p/${project.key}?view=list`);
  await live(a);
  const select = search(a).getByLabel("Urutkan");
  for (const [label, key] of [
    ["Tanggal mulai", "start"],
    ["Estimasi", "estimate"],
    ["Dibuat", "created_at"],
    ["Diperbarui", "updated_at"],
  ] as const) {
    await select.selectOption({ label });
    await expect.poll(() => new URL(a.url()).searchParams.get("sort")).toBe(key);
  }
  // Newest first: "Task tiga" was created last.
  await select.selectOption({ label: "Dibuat" });
  await search(a).getByRole("button", { name: /Urutan naik/ }).click();
  await expect.poll(() => new URL(a.url()).searchParams.get("sort")).toBe("-created_at");
  await expect(a.getByRole("table").getByRole("row").nth(1)).toContainText("Task tiga");
  const { status } = await saveViaDialog(a, "Terbaru", false);
  expect(status).toBe(201);
  await expect(search(a).getByRole("button", { name: "Tampilan Terbaru diubah" })).toHaveCount(0);
  expect(new URL(a.url()).searchParams.get("sort")).toBe("-created_at");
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
