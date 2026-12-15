import { expect, test as base, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, collectCspViolations, createItem, createMember, createProject, expectNoPageOverflow, live, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";

// "Bagikan task": A (admin) shares a task, a stranger without an account reads it and its files, B (member) sees
// that it is public but cannot switch it.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; b: Page; stranger: BrowserContext; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "BT"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1440, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  stranger: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 390, height: 844 }, acceptDownloads: true });
    await provide(ctx);
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Ratna");
});

/** An 8×8 PNG (the api draws a preview only of an image it can decode). */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGMwSJiAFTEMLQkACmxIAasRElQAAAAASUVORK5CYII=", "base64");

async function attach(request: APIRequestContext, itemId: string, name: string, data: Buffer): Promise<string> {
  const res = await request.post(`/api/items/${itemId}/attachments`, {
    headers: { Origin: ORIGIN, "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name) },
    data,
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).attachment.id;
}

const panel = (p: Page) => p.locator("[data-item-panel]");
const shareButton = (p: Page) => panel(p).getByRole("button", { name: "Bagikan", exact: true });
const dialog = (p: Page) => p.getByRole("dialog", { name: "Bagikan task" });
const toggle = (p: Page) => dialog(p).getByRole("switch", { name: "Bagikan ke publik" });
const publicLink = (p: Page) => dialog(p).getByRole("textbox", { name: "Tautan publik" });

test("share a task, read it and its files without an account, switch it off and get a new link", async ({ a, b, stranger, project }) => {
  const parent = await createItem(a.request, project.id, "Perbaiki laporan bulanan");
  const res = await a.request.post(`/api/projects/${project.id}/items`, { headers: { Origin: ORIGIN }, data: { title: "Anak rahasia", parent_id: parent.id } });
  expect(res.status(), await res.text()).toBe(201);
  const me = await (await a.request.get("/api/me")).json();
  const meId: string = me.user?.id ?? me.id;
  expect(meId).toBeTruthy();
  const patched = await a.request.patch(`/api/items/${parent.id}`, {
    headers: { Origin: ORIGIN },
    data: {
      due_date: "2026-12-31",
      requester_name: "Pemohon Sari",
      description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mohon cek angka ini, " }, { type: "mention", attrs: { id: meId, label: "Admin E2E" } }] }] },
      expected_description_rev: 0,
    },
  });
  expect(patched.status(), await patched.text()).toBe(200);
  const comment = await a.request.post(`/api/items/${parent.id}/comments`, {
    headers: { Origin: ORIGIN },
    data: { body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "komentar internal" }] }] } },
  });
  expect(comment.status(), await comment.text()).toBeLessThan(300);
  await attach(a.request, parent.id, "tangkapan.png", PNG);

  await b.goto(`/p/${project.key}?item=${parent.key}`);
  await live(b);
  await a.goto(`/p/${project.key}?item=${parent.key}`);

  // Off by default.
  await shareButton(a).click();
  await expect(toggle(a)).not.toBeChecked();
  await expect(dialog(a)).toContainText("Siapa pun yang punya tautan ini bisa membaca judul, deskripsi, lampiran, status, tenggat, dan progres subtask tanpa login. Komentar dan nama anggota tidak ikut.");
  await expect(dialog(a).getByRole("list", { name: "Lampiran yang ikut dibagikan" })).toContainText("tangkapan.png");
  await expect(dialog(a)).toContainText("Lampiran yang ditambahkan nanti juga ikut.");
  await toggle(a).click(); // it flips when the api has answered
  const first = await publicLink(a).inputValue();
  expect(first).toMatch(new RegExp(`^${ORIGIN}/s/[A-Za-z0-9_-]{43}$`));
  await dialog(a).getByRole("button", { name: "Salin tautan" }).click();
  expect(await a.evaluate(() => navigator.clipboard.readText())).toBe(first);
  await a.keyboard.press("Escape");
  await expect(shareButton(a)).toBeFocused();
  await expect(panel(a).locator("[data-task-public]")).toBeVisible();

  // A member sees the badge (live) and the link, and may not switch it.
  await expect(panel(b).locator("[data-task-public]")).toBeVisible();
  await shareButton(b).click();
  await expect(toggle(b)).toBeDisabled();
  await expect(dialog(b)).toContainText("Hanya pembuat task atau admin yang bisa mengubahnya.");
  await expect(publicLink(b)).toHaveValue(first);
  await b.keyboard.press("Escape");

  // The stranger, on a phone.
  const head = await stranger.request.get(first);
  expect(head.headers()["referrer-policy"]).toBe("no-referrer");
  expect(head.headers()["cache-control"]).toContain("no-store");
  const s = await stranger.newPage();
  const csp = await collectCspViolations(s);
  const calls: string[] = [];
  s.on("request", (r) => calls.push(new URL(r.url()).pathname));
  await s.goto(first);
  const main = s.locator("main");
  await expect(s.getByRole("heading", { level: 1, name: "Perbaiki laporan bulanan" })).toBeVisible();
  await expect(main).toContainText(parent.key);
  await expect(main).toContainText("Belum dimulai");
  await expect(main).toContainText("31 Des 2026");
  await expect(main).toContainText("Progres subtask: 0 dari 1 selesai");
  await expect(main).toContainText("Mohon cek angka ini, Anggota");
  for (const hidden of ["Anak rahasia", "komentar internal", "Sari", "Admin E2E", member.name]) await expect(main).not.toContainText(hidden);
  await expectNoPageOverflow(s);

  // Its file: a preview that loads, and a download.
  const thumb = main.locator("img[src$='/thumb']");
  await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const download = s.waitForEvent("download");
  // A click on the picture shows it large; Esc brings the task back.
  const page = main.page();
  await main.getByRole("button", { name: "Lihat tangkapan.png" }).click();
  const viewer = page.getByRole("dialog", { name: "tangkapan.png" });
  await expect.poll(() => viewer.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await main.getByRole("link", { name: "Unduh tangkapan.png" }).click();
  expect((await download).suggestedFilename()).toBe("tangkapan.png");
  const file = (await main.getByRole("link", { name: "Unduh tangkapan.png" }).getAttribute("href"))!;
  const served = await stranger.request.get(file);
  expect(served.status()).toBe(200);
  expect(served.headers()["content-disposition"]).toContain("attachment;");
  expect(served.headers()["content-security-policy"]).toContain("sandbox");
  expect(served.headers()["x-content-type-options"]).toBe("nosniff");
  expect(served.headers()["cache-control"]).toBe("no-store");
  // Nothing but the share api: no session, no member data.
  expect(calls.filter((c) => c.startsWith("/api/") && !c.startsWith("/api/share/"))).toEqual([]);
  expect(await csp()).toEqual([]);

  // Off: the link and its files are dead at once.
  await shareButton(a).click();
  await toggle(a).click();
  await expect(toggle(a)).not.toBeChecked();
  await expect(publicLink(a)).toHaveCount(0);
  expect((await stranger.request.get(file)).status()).toBe(404);
  await s.reload();
  await expect(s.getByText("Tautan ini sudah dimatikan.")).toBeVisible();
  await expect(panel(b).locator("[data-task-public]")).toHaveCount(0);

  // On again: a new link, the old one stays dead.
  await toggle(a).click();
  const second = await publicLink(a).inputValue();
  expect(second).not.toBe(first);
  await s.reload();
  await expect(s.getByText("Tautan ini sudah dimatikan.")).toBeVisible();
  await s.goto(second);
  await expect(s.getByRole("heading", { level: 1, name: "Perbaiki laporan bulanan" })).toBeVisible();

  // Deleted: closed for good.
  expect((await a.request.delete(`/api/items/${parent.id}`, { headers: { Origin: ORIGIN } })).status()).toBeLessThan(300);
  await s.reload();
  await expect(s.getByText("Tautan ini sudah dimatikan.")).toBeVisible();
});
