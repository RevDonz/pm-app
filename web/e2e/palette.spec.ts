import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  createItem,
  createMember,
  createProject,
  moveViaApi,
  ORIGIN,
  snapshot,
  statusNamed,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "K"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Palet");
});

const uniq = () => Math.random().toString(36).slice(2, 8);
const palette = (p: Page) => p.locator("[data-palette]");
const combobox = (p: Page) => palette(p).getByRole("combobox");
const taskRows = (p: Page) => palette(p).locator('[role="option"][data-kind="task"]');

/** Ctrl+K once the page listens (a press before hydration reaches the browser, not the app). */
async function openPalette(p: Page) {
  await expect(async () => {
    if ((await palette(p).count()) === 0) await p.keyboard.press("Control+k");
    await expect(combobox(p)).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

async function seed(p: Page, project: TestProject, title: string, status = "To Do") {
  const snap = await snapshot(p.request, project.id);
  return createItem(p.request, project.id, title, statusNamed(snap, status).id);
}

test("Ctrl+K opens from inside the description editor", async ({ a, project }) => {
  await seed(a, project, "Tulis catatan rilis");
  await a.goto(`/p/${project.key}`);
  await cardIn(a, "To Do", "Tulis catatan rilis").click();
  await a.getByRole("dialog").getByRole("textbox", { name: "Deskripsi" }).click();
  // CSS, not a role: while the palette is open the panel is hidden from the accessibility tree.
  const editor = a.locator('[role="dialog"] [contenteditable="true"]').first();
  await expect(editor).toBeFocused();
  await a.keyboard.type("Ringkasan ");
  await a.keyboard.press("Control+k");
  await expect(combobox(a)).toBeFocused();
  await expect(combobox(a)).toHaveAttribute("placeholder", "Cari task, proyek, atau perintah…");
  // The editor kept its text and did not open its own link prompt.
  await expect(editor).toContainText("Ringkasan");
  // Esc at the top closes; focus goes back where it was.
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);
  await expect(editor).toBeFocused();
  // Ctrl+K toggles: open, then closed again.
  await a.keyboard.press("Control+k");
  await expect(combobox(a)).toBeVisible();
  await a.keyboard.press("Control+k");
  await expect(palette(a)).toHaveCount(0);
});

test("a non-member never sees a private project's task in the palette", async ({ browser, a, project }) => {
  const word = `zebra${uniq()}`;
  // A private project the member is not in, and a public one with the same word.
  const res = await a.request.post("/api/projects", {
    headers: { Origin: ORIGIN },
    data: { name: `Rahasia ${word}`, key: "PV" + uniq().toUpperCase().replace(/[^A-Z0-9]/g, "X"), emoji: "🔒", is_private: true },
  });
  expect(res.status(), await res.text()).toBe(201);
  const priv = await res.json();
  const privProject: TestProject = { id: priv.id ?? priv.project?.id, key: priv.key ?? priv.project?.key, name: priv.name ?? priv.project?.name };
  await seed(a, privProject, `Gaji direksi ${word}`);
  await seed(a, project, `Jadwal piket ${word}`);

  // The admin (a member of both) finds both.
  await a.goto("/inbox");
  await openPalette(a);
  await combobox(a).fill(word);
  await expect(taskRows(a)).toHaveCount(2);

  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await ctx.newPage();
  try {
    // The member was never added to the private project; a recent key of it in storage is dropped too.
    const meId = (await (await b.request.get("/api/me")).json()).user.id;
    await b.goto("/inbox");
    await b.evaluate(([id, key]) => localStorage.setItem(`pm-recent:${id}`, JSON.stringify([`${key}-1`])), [meId, privProject.key]);
    await b.reload();
    await openPalette(b);
    await expect(palette(b).getByRole("group", { name: "Perintah" })).toBeVisible();
    await expect(palette(b)).not.toContainText("Terakhir dibuka");
    await expect(palette(b)).not.toContainText("Gaji direksi");

    await combobox(b).fill(word);
    await expect(taskRows(b)).toHaveCount(1);
    await expect(taskRows(b).first()).toContainText(`Jadwal piket ${word}`);
    await expect(palette(b)).not.toContainText("Gaji direksi");
    await expect(palette(b)).not.toContainText(privProject.key);
    // Nor in the archive.
    await palette(b).getByRole("option", { name: `Cari di arsip: "${word}"` }).click();
    await expect(palette(b)).toContainText(`Tidak ada yang cocok dengan "${word}".`);
    await expect(palette(b)).not.toContainText("Gaji direksi");
  } finally {
    await ctx.close();
  }
});

test("'Cari di arsip' finds an archived task", async ({ a, project }) => {
  const word = `arsipkan${uniq()}`;
  const it = await seed(a, project, `Laporan lama ${word}`);
  await moveViaApi(a.request, it.id, statusNamed(await snapshot(a.request, project.id), "Done").id);
  const res = await a.request.post(`/api/items/${it.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(res.status(), await res.text()).toBe(200);

  await a.goto(`/p/${project.key}`);
  await openPalette(a);
  await combobox(a).fill(word);
  await expect(palette(a)).toContainText(`Tidak ada yang cocok dengan "${word}".`);
  const archiveRow = palette(a).getByRole("option").last();
  await expect(archiveRow).toHaveText(`Cari di arsip: "${word}"`);
  await combobox(a).press("End");
  await combobox(a).press("ArrowUp"); // wraps to the last row
  await expect(combobox(a)).toHaveAttribute("aria-activedescendant", (await archiveRow.getAttribute("id"))!);
  await combobox(a).press("Enter");
  await expect(palette(a)).toContainText("Cari di arsip ›");
  await expect(taskRows(a)).toHaveCount(1);
  await expect(taskRows(a).first()).toContainText(`Laporan lama ${word}`);
  await expect(taskRows(a).first()).toContainText("arsip");
  // Backspace on the emptied input goes back up.
  await combobox(a).fill("");
  await combobox(a).press("Backspace");
  await expect(palette(a)).not.toContainText("Cari di arsip ›");
  await expect(combobox(a)).toHaveValue(word);
});

test("'Ubah status…' to Menunggu Konfirmasi opens the awaiting dialog", async ({ a, project }) => {
  await seed(a, project, "Kirim invoice klien");
  await a.goto(`/p/${project.key}`);
  await cardIn(a, "To Do", "Kirim invoice klien").click();
  const heading = a.locator("[data-panel-heading]");
  await expect(heading).toHaveText(`${project.key}-1`);

  await openPalette(a);
  await combobox(a).fill("ubah status");
  await combobox(a).press("Enter");
  await expect(palette(a)).toContainText("Ubah status ›");
  await combobox(a).fill("menunggu");
  await expect(palette(a).getByRole("option")).toHaveCount(1);
  await combobox(a).press("Enter");

  const dialog = a.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(dialog).toHaveCount(0);
  // Cancelled: the task stays in To Do and focus is back on the panel.
  await expect(heading).toBeFocused();
  await expect(a.getByRole("dialog").locator("header")).toContainText("To Do");

  // A plain status change goes through the same move, and the task is now in "Terakhir dibuka".
  await openPalette(a);
  await expect(palette(a).getByRole("group", { name: "Terakhir dibuka" })).toContainText("Kirim invoice klien");
  await combobox(a).fill("ubah status");
  await combobox(a).press("Enter");
  await combobox(a).fill("in progress");
  await combobox(a).press("Enter");
  await expect(heading).toBeFocused();
  await expect(a.getByRole("dialog").locator("header")).toContainText("In Progress");
});

test("opening a task from the palette focuses the panel heading; phone opens a full-screen sheet", async ({ browser, a, project }) => {
  await seed(a, project, "Rapikan gudang cabang");
  await a.goto("/inbox");
  // Desktop: the sidebar button, named by its visible text ("Cari… Ctrl K") plus "atau jalankan perintah".
  await a.getByRole("button", { name: /^Cari… .*atau jalankan perintah$/ }).click();
  await combobox(a).fill("gudang cabang");
  await expect(taskRows(a).first()).toContainText("Rapikan gudang cabang");
  await combobox(a).press("Enter");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}\\?item=${project.key}-1$`));
  await expect(a.locator("[data-panel-heading]")).toBeFocused();

  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  try {
    await p.goto("/inbox");
    const btn = p.getByRole("banner").getByRole("button", { name: "Cari atau jalankan perintah" });
    const box = (await btn.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    await btn.click();
    const sheet = (await palette(p).boundingBox())!;
    expect(sheet.width).toBe(390);
    expect(sheet.y).toBe(0);
    await expect(palette(p).getByRole("button", { name: "Tutup" })).toBeVisible();
    await palette(p).getByRole("button", { name: "Tutup" }).click();
    await expect(palette(p)).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});
