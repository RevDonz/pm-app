import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, live, ORIGIN, WIDE, type ApiItem, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Attachments in the item panel (spec §5.6, T29): upload with progress, the
// thumbnail grid and file rows, the lightbox, delete, and the board card's
// Paperclip count in another browser. `make e2e` runs the api with
// UPLOAD_DIR=.e2e-uploads.
let adminState: StorageState;
let member: E2EUser;

const PHOTO = path.resolve(__dirname, "fixtures/photo.png");
const PDF = path.resolve(__dirname, "fixtures/notes.pdf");

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "AT"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1280, height: 900 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Laras");
});

const panel = (p: Page) => p.getByRole("dialog").first();
const section = (p: Page) => panel(p).locator('[data-panel-section="Lampiran"]');
const lightbox = (p: Page) => p.locator("[data-lightbox]");

async function attach(request: APIRequestContext, item: ApiItem, name: string, file: string): Promise<{ id: string }> {
  const res = await request.post(`/api/items/${item.id}/attachments`, {
    headers: { Origin: ORIGIN, "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name), "X-Client-Mutation-Id": randomUUID() },
    data: readFileSync(file),
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).attachment;
}

async function openItem(p: Page, project: TestProject, key: string) {
  await p.goto(`/p/${project.key}?item=${key}`);
  await expect(panel(p).getByRole("textbox", { name: "Judul" })).toBeVisible();
  await live(p);
}

test("upload an image and a PDF; thumbnail grid and file row; the other browser's card shows the Paperclip count within 1 s", async ({ browser, a, project }) => {
  const it = await createItem(a.request, project.id, "Foto rak toko");
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}`);
    await live(b);
    const card = b.locator(`[data-item-id="${it.id}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator('[data-meta="attachments"]')).toHaveCount(0);

    await openItem(a, project, it.key);
    // Empty: only the drop area.
    await expect(section(a)).toContainText("Seret file ke sini atau pilih file · maks. 20 MB per file.");

    // When each upload's answer arrived (the clock for the other browser's 1 s).
    const answered: number[] = [];
    a.on("response", (r) => {
      if (r.url().endsWith(`/api/items/${it.id}/attachments`) && r.request().method() === "POST" && r.status() === 201) answered.push(Date.now());
    });
    await section(a).locator('input[type="file"]').setInputFiles([PHOTO, PDF]);
    await expect.poll(() => answered.length, { intervals: [20] }).toBe(2);
    const doneAt = Math.max(...answered);
    // The other browser's card first (A's own checks must not eat its budget): Paperclip + 2, within 1 s.
    await expect(card.locator('[data-meta="attachments"]')).toHaveAttribute("aria-label", "2 lampiran", { timeout: 1000 });
    expect(Date.now() - doneAt).toBeLessThan(1000);
    await expect(card.locator('[data-meta="attachments"]')).toHaveText("2");

    const thumb = section(a).getByRole("img", { name: "photo.png" });
    await expect(thumb).toBeVisible();
    await expect(section(a).locator('[data-attachment-row]').filter({ hasText: "notes.pdf" })).toBeVisible();
    expect(await thumb.getAttribute("src")).toMatch(/^\/api\/attachments\/[0-9a-f-]+\/thumb$/);
    await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    const row = section(a).locator("[data-attachment-row]").filter({ hasText: "notes.pdf" });
    await expect(row).toContainText("587 B");
    await expect(row).toContainText("Admin E2E");
    await expect(panel(a).getByRole("button", { name: /^Lampiran · 2$/ })).toBeVisible();
    await expect(section(a).getByRole("progressbar")).toHaveCount(0);

    // And the other browser's panel lists both (the list follows attachment.* events).
    await openItem(b, project, it.key);
    await expect(section(b).getByRole("img", { name: "photo.png" })).toBeVisible();
    await expect(section(b).locator("[data-attachment-row]").filter({ hasText: "notes.pdf" })).toBeVisible();
  } finally {
    await bctx.close();
  }
});

test("lightbox arrows and Unduh", async ({ a, project }) => {
  const it = await createItem(a.request, project.id, "Desain spanduk");
  await attach(a.request, it, "depan.png", PHOTO);
  await attach(a.request, it, "belakang.png", PHOTO);
  await openItem(a, project, it.key);

  await section(a).getByRole("button", { name: "depan.png", exact: true }).click();
  const lb = lightbox(a);
  await expect(lb).toBeVisible();
  await expect(lb.getByRole("img", { name: "depan.png" })).toBeVisible();
  // The original, not the thumbnail.
  expect(await lb.getByRole("img").getAttribute("src")).toMatch(/^\/api\/attachments\/[0-9a-f-]+$/);
  await expect(lb).toContainText("Gambar 1 dari 2");
  await expect(lb.getByRole("button", { name: "Gambar sebelumnya" })).toBeDisabled();

  await a.keyboard.press("ArrowRight");
  await expect(lb.getByRole("img", { name: "belakang.png" })).toBeVisible();
  await expect(lb).toContainText("Gambar 2 dari 2");
  await lb.getByRole("button", { name: "Gambar sebelumnya" }).click();
  await expect(lb.getByRole("img", { name: "depan.png" })).toBeVisible();
  // Clicked to the end, the focused "Gambar berikutnya" turns disabled: ← still works.
  await lb.getByRole("button", { name: "Gambar berikutnya" }).click();
  await expect(lb.getByRole("img", { name: "belakang.png" })).toBeVisible();
  await expect(lb.getByRole("button", { name: "Gambar berikutnya" })).toBeDisabled();
  await a.keyboard.press("ArrowLeft");
  await expect(lb.getByRole("img", { name: "depan.png" })).toBeVisible();

  const download = a.waitForEvent("download");
  await lb.getByRole("link", { name: "Unduh" }).click();
  expect((await download).suggestedFilename()).toBe("depan.png");

  // Esc closes the lightbox only; the panel stays.
  await a.keyboard.press("Escape");
  await expect(lb).toBeHidden();
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toBeVisible();
});

test("delete asks first with the exact copy", async ({ a, project }) => {
  const it = await createItem(a.request, project.id, "Kontrak sewa");
  await attach(a.request, it, "notes.pdf", PDF);
  await openItem(a, project, it.key);

  const row = section(a).locator("[data-attachment-row]").filter({ hasText: "notes.pdf" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Aksi untuk notes.pdf" }).click();
  await expect(a.getByRole("menuitem", { name: "Unduh" })).toBeVisible();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  const dlg = a.getByRole("dialog", { name: 'Hapus lampiran "notes.pdf"?' });
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("Lampiran yang dihapus tidak bisa dikembalikan.");
  await dlg.getByRole("button", { name: "Batal" }).click();
  await expect(dlg).toBeHidden();
  await expect(row).toBeVisible();

  await row.getByRole("button", { name: "Aksi untuk notes.pdf" }).click();
  await a.getByRole("menuitem", { name: "Hapus" }).click();
  const deleted = a.waitForResponse((r) => r.url().includes("/api/attachments/") && r.request().method() === "DELETE");
  await a.getByRole("dialog", { name: 'Hapus lampiran "notes.pdf"?' }).getByRole("button", { name: "Hapus" }).click();
  expect((await deleted).status()).toBe(204);
  await expect(row).toHaveCount(0);
  // Empty again: back to the drop area alone.
  await expect(section(a)).toContainText("Seret file ke sini atau pilih file · maks. 20 MB per file.");
});

test("390px: 'Tambah lampiran' is 44 px and the lightbox is full screen", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  try {
    const it = await createItem(p.request, project.id, "Foto struk");
    await attach(p.request, it, "struk-1.png", PHOTO);
    await attach(p.request, it, "struk-2.png", PHOTO);
    await openItem(p, project, it.key);
    // Phones start with the sections below the description folded.
    await section(p).getByRole("button", { name: /^Lampiran · 2$/ }).click();

    const add = section(p).getByRole("button", { name: "Tambah lampiran" });
    await expect(add).toBeVisible();
    expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // The picker allows the camera: no capture, no accept filter.
    const input = section(p).locator('input[type="file"]');
    expect(await input.getAttribute("capture")).toBeNull();
    expect(await input.getAttribute("accept")).toBeNull();

    await section(p).getByRole("button", { name: "struk-1.png", exact: true }).click();
    const lb = lightbox(p);
    await expect(lb.getByRole("img", { name: "struk-1.png" })).toBeVisible();
    const box = (await lb.boundingBox())!;
    expect(box.x).toBe(0);
    expect(box.y).toBe(0);
    expect(box.width).toBe(390);
    expect(box.height).toBe(844);
    for (const name of ["Gambar sebelumnya", "Gambar berikutnya", "Tutup"]) {
      const b = (await lb.getByRole("button", { name }).boundingBox())!;
      expect(b.width, name).toBeGreaterThanOrEqual(44);
      expect(b.height, name).toBeGreaterThanOrEqual(44);
    }
    // A swipe to the left shows the next image.
    const stage = (await lb.locator("[data-lightbox-stage]").boundingBox())!;
    const y = stage.y + stage.height / 2;
    await lb.locator("[data-lightbox-stage]").dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 300, clientY: y, isPrimary: true, bubbles: true });
    await lb.locator("[data-lightbox-stage]").dispatchEvent("pointermove", { pointerId: 1, pointerType: "touch", clientX: 200, clientY: y, isPrimary: true, bubbles: true });
    await lb.locator("[data-lightbox-stage]").dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: 120, clientY: y, isPrimary: true, bubbles: true });
    await expect(lb.getByRole("img", { name: "struk-2.png" })).toBeVisible();
  } finally {
    await ctx.close();
  }
});
