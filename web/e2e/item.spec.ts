import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  openSection,
  createItem,
  createMember,
  createProject,
  live,
  moveViaApi,
  ORIGIN,
  snapshot,
  statusNamed,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

const ADMIN_NAME = "Admin E2E"; // the name `admin create` gives the E2E admin

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; b: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "I"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Budi");
});

async function seed(a: Page, project: TestProject, title: string, status = "To Do") {
  const snap = await snapshot(a.request, project.id);
  return createItem(a.request, project.id, title, statusNamed(snap, status).id);
}

const panel = (p: Page) => p.getByRole("dialog");
const editorOf = (p: Page) => panel(p).getByRole("textbox", { name: "Deskripsi" });

/** Opens the panel by clicking the card, the way a person does. */
async function openPanel(p: Page, project: TestProject, title: string) {
  await p.goto(`/p/${project.key}`);
  await cardIn(p, "To Do", title).click();
  await expect(p).toHaveURL(new RegExp(`item=${project.key}-1$`));
  await expect(panel(p)).toBeVisible();
  await expect(editorOf(p)).toBeVisible();
  await expect(panel(p).getByRole("button", { name: "Simpan" })).toBeDisabled(); // a clean editor has nothing to save
  await live(p);
}

/** Types into the description after moving the caret to its end. */
async function typeInEditor(p: Page, text: string) {
  await editorOf(p).click();
  await p.keyboard.press("ControlOrMeta+End");
  await p.keyboard.type(text);
}

test("edit title and description persists", async ({ a, project }) => {
  const item = await seed(a, project, "Judul awal");
  const meBody = await (await a.request.get("/api/me")).json();
  const me = meBody.user ?? meBody;
  await openPanel(a, project, "Judul awal");
  await openSection(panel(a), "Aktivitas");

  // Title: commit on Enter.
  const title = panel(a).getByRole("textbox", { name: "Judul" });
  await title.fill("Judul baru");
  await title.press("Enter");
  await expect(panel(a).getByText(`${ADMIN_NAME} mengubah judul dari "Judul awal" menjadi "Judul baru"`)).toBeVisible();

  // Description with a mention picked from the list by keyboard.
  await typeInEditor(a, "Langkah pertama ");
  // The whole handle, so exactly one member is suggested (Enter takes the first one, sorted by name).
  await a.keyboard.type(`@${me.handle}`);
  const suggestions = a.getByRole("listbox", { name: "Sebut anggota" }).getByRole("option");
  await expect(suggestions).toHaveCount(1);
  await expect(suggestions.first()).toContainText(`@${me.handle}`);
  await a.keyboard.press("Enter");
  await expect(a.getByRole("listbox", { name: "Sebut anggota" })).toBeHidden();
  await a.keyboard.type("tolong cek");
  // Simpan is disabled while the save is in flight too (Button `loading`): wait for the answer, then for the clean state.
  const saved = a.waitForResponse((r) => r.url().endsWith(`/api/items/${item.id}`) && r.request().method() === "PATCH");
  await panel(a).getByRole("button", { name: "Simpan" }).click();
  expect((await saved).status()).toBeLessThan(300);
  await expect(panel(a).getByText("Ketik @ untuk menyebut anggota", { exact: true })).toBeVisible(); // saved: nothing left to save
  await expect(panel(a).getByRole("button", { name: "Simpan" })).toBeDisabled();

  // The server stored a mention node carrying the user id.
  const stored = await (await a.request.get(`/api/items/${item.id}`)).json();
  expect(stored.item.title).toBe("Judul baru");
  expect(JSON.stringify(stored.item.description)).toContain(`"id":"${me.id}"`);

  // Persists across a reload, with the panel still open.
  await a.reload();
  await expect(panel(a).getByRole("textbox", { name: "Judul" })).toHaveValue("Judul baru");
  await expect(editorOf(a)).toContainText("Langkah pertama");
  await expect(editorOf(a)).toContainText("tolong cek");
  await expect(editorOf(a).getByText(`@${me.handle}`)).toBeVisible();

  // Esc closes the panel (the description is saved) and keeps the board.
  await a.keyboard.press("Escape");
  await expect(panel(a)).toBeHidden();
  await expect(a).not.toHaveURL(/item=/);
  await expect(cardIn(a, "To Do", "Judul baru")).toBeVisible();
});

test("a title that is empty is refused and Esc cancels an edit", async ({ a, project }) => {
  await seed(a, project, "Tetap");
  await openPanel(a, project, "Tetap");
  const title = panel(a).getByRole("textbox", { name: "Judul" });
  await title.fill("   ");
  await title.press("Enter");
  await expect(panel(a).getByText("Judul harus 1–300 karakter")).toBeVisible();
  await title.press("Escape"); // cancels the edit, does not close the panel
  await expect(panel(a)).toBeVisible();
  await expect(title).toHaveValue("Tetap");

  // Esc again closes it, and focus goes back to the card that opened it.
  await title.press("Escape");
  await expect(panel(a)).toBeHidden();
  await expect(a).not.toHaveURL(/item=/);
  await expect(cardIn(a, "To Do", "Tetap")).toBeFocused();
});

test("description conflict shows resolve prompt", async ({ a, b, project }) => {
  const item = await seed(a, project, "Rebutan deskripsi");
  await Promise.all([openPanel(a, project, "Rebutan deskripsi"), openPanel(b, project, "Rebutan deskripsi")]);

  // A has unsaved edits; B saves a different description.
  await typeInEditor(a, "Versi A");
  await typeInEditor(b, "Versi B");
  await panel(b).getByRole("button", { name: "Simpan" }).click();
  await expect(panel(b).getByRole("button", { name: "Simpan" })).toBeDisabled();

  // A's text is not clobbered; a quiet notice names B.
  await expect(panel(a).getByText(`Ada perubahan dari ${member.name}`)).toBeVisible();
  await expect(editorOf(a)).toContainText("Versi A");
  await expect(editorOf(a)).not.toContainText("Versi B");

  // Saving now conflicts.
  await panel(a).getByRole("button", { name: "Simpan" }).click();
  const prompt = panel(a).getByRole("alert").filter({ hasText: `Deskripsi diubah ${member.name}.` });
  await expect(prompt).toBeVisible();

  // "Muat versi terbaru" shows B's text and drops A's.
  await prompt.getByRole("button", { name: "Muat versi terbaru" }).click();
  await expect(prompt).toBeHidden();
  await expect(editorOf(a)).toContainText("Versi B");
  await expect(editorOf(a)).not.toContainText("Versi A");

  // Again: A edits, B saves, and this time A overwrites.
  await typeInEditor(a, " lalu A");
  await typeInEditor(b, " lalu B");
  await panel(b).getByRole("button", { name: "Simpan" }).click();
  await expect(panel(a).getByText(`Ada perubahan dari ${member.name}`)).toBeVisible();
  await panel(a).getByRole("button", { name: "Simpan" }).click();
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Timpa" }).click();
  await expect(prompt).toBeHidden();
  await expect(panel(a).getByRole("button", { name: "Simpan" })).toBeDisabled();

  const stored = JSON.stringify((await (await a.request.get(`/api/items/${item.id}`)).json()).item.description);
  expect(stored).toContain("lalu A");
  expect(stored).not.toContain("lalu B");
});

test("a description draft survives leaving the page and is restored", async ({ a, project }) => {
  const item = await seed(a, project, "Draf deskripsi");
  await openPanel(a, project, "Draf deskripsi");
  await typeInEditor(a, "Draf yang hilang");
  // The draft is written 500 ms after the last keystroke.
  await expect.poll(() => a.evaluate((id) => Object.keys(sessionStorage).find((k) => k.startsWith("pm-draft:desc:") && k.endsWith(`:${id}`)) ?? null, item.id)).not.toBeNull();

  // Back to the board (the panel would hold on with its own question, so leave through the page itself), then forward.
  await a.goto(`/p/${project.key}`);
  await a.goto(`/p/${project.key}?item=${project.key}-1`);
  await expect(panel(a)).toBeVisible();
  await expect(editorOf(a)).toBeVisible();
  await expect(editorOf(a)).not.toContainText("Draf yang hilang");
  const prompt = panel(a).getByText(/Ada draf deskripsi yang belum disimpan \(.+\)\./);
  await expect(prompt).toBeVisible();
  await panel(a).getByRole("button", { name: "Pulihkan" }).click();
  await expect(prompt).toBeHidden();
  await expect(editorOf(a)).toContainText("Draf yang hilang");

  await panel(a).getByRole("button", { name: "Simpan" }).click();
  await expect(panel(a).getByRole("button", { name: "Simpan" })).toBeDisabled();
  await a.reload();
  await expect(editorOf(a)).toContainText("Draf yang hilang");
  await expect(panel(a).getByText(/Ada draf deskripsi/)).toHaveCount(0);
  expect(JSON.stringify((await (await a.request.get(`/api/items/${item.id}`)).json()).item.description)).toContain("Draf yang hilang");
});

test("activity appears live on second user's open panel", async ({ a, b, project }) => {
  const item = await seed(a, project, "Aktivitas langsung");
  await Promise.all([openPanel(a, project, "Aktivitas langsung"), openPanel(b, project, "Aktivitas langsung")]);

  // Presence: B sees that A has the task open.
  await expect(panel(b).getByText(`${ADMIN_NAME} juga membuka task ini`)).toBeVisible();
  await expect(panel(a).getByText(`${member.name} juga membuka task ini`)).toBeVisible();

  // The history so far, loaded on open; Aktivitas starts folded.
  await openSection(panel(b), "Aktivitas");
  const log = panel(b).getByRole("list", { name: "Daftar aktivitas" });
  await expect(log.getByText(`${ADMIN_NAME} membuat task ini`)).toBeVisible();

  // A edits a field: B's field and activity follow without a reload.
  await panel(a).getByLabel("Prioritas").selectOption("high");
  await expect(log.getByText(`${ADMIN_NAME} mengubah prioritas dari Tidak ada menjadi Tinggi`)).toBeVisible();
  await expect(panel(b).getByLabel("Prioritas")).toHaveValue("high");

  // A move shows with the column's name, newest last.
  const snap = await snapshot(a.request, project.id);
  await moveViaApi(a.request, item.id, statusNamed(snap, "In Progress").id);
  const moved = log.getByText(`${ADMIN_NAME} memindahkan ke In Progress`);
  await expect(moved).toBeVisible();
  const rows = await log.getByRole("listitem").allInnerTexts();
  expect(rows.at(-1)).toContain("memindahkan ke In Progress");

  // Relative time with the absolute Jakarta time in a tooltip.
  await expect(log.getByRole("listitem").last().locator("time")).toHaveText(/baru saja|menit lalu/);
  // The panel now scrolls (requester and comments sections): bring the row into view first, since a scroll closes a tooltip.
  await log.getByRole("listitem").last().locator("time").scrollIntoViewIfNeeded();
  await b.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))); // scroll events arrive a frame later
  await log.getByRole("listitem").last().locator("time").focus();
  await expect(b.getByRole("tooltip")).toContainText(/WIB$/);

  // A closes the panel: B no longer sees the presence line.
  await a.keyboard.press("Escape");
  await expect(panel(b).getByText("juga membuka task ini")).toBeHidden();
});

test("Aktivitas starts folded; each section's fold is remembered across a reload", async ({ a, project }) => {
  await seed(a, project, "Lipatan");
  await openPanel(a, project, "Lipatan");
  const head = (title: string) => panel(a).locator(`[data-panel-section="${title}"] h3 button`);
  await expect(head("Aktivitas")).toHaveAttribute("aria-expanded", "false");
  await expect(head("Komentar")).toHaveAttribute("aria-expanded", "true");
  await expect(panel(a).getByRole("list", { name: "Daftar aktivitas" })).toHaveCount(0);

  // By keyboard: a header is a real button.
  await head("Aktivitas").focus();
  await a.keyboard.press("Enter");
  await expect(panel(a).getByRole("list", { name: "Daftar aktivitas" })).toBeVisible();
  await head("Komentar").focus();
  await a.keyboard.press("Space");
  await a.reload();
  await expect(head("Aktivitas")).toHaveAttribute("aria-expanded", "true");
  await expect(head("Komentar")).toHaveAttribute("aria-expanded", "false");
});

test("bug fields appear only for bugs and save together", async ({ a, project }) => {
  await seed(a, project, "Aplikasi crash");
  await openPanel(a, project, "Aplikasi crash");
  await expect(panel(a).getByLabel("Tingkat keparahan")).toHaveCount(0);

  await panel(a).getByLabel("Tipe").selectOption("bug");
  await panel(a).getByLabel("Tingkat keparahan").selectOption("critical");
  await panel(a).getByLabel("Environment").selectOption("staging");
  await panel(a).getByLabel("Versi aplikasi").fill("2.4.1");
  await panel(a).getByLabel("Langkah mereproduksi").fill("1. Buka\n2. Crash");
  await panel(a).getByLabel("Langkah mereproduksi").blur();

  await expect
    .poll(async () => {
      const snap = await snapshot(a.request, project.id);
      return JSON.stringify((snap.items[0] as unknown as { bug: unknown }).bug);
    })
    .toBe(JSON.stringify({ severity: "critical", app_version: "2.4.1", environment: "staging", steps: "1. Buka\n2. Crash" }));

  await panel(a).getByLabel("Tipe").selectOption("task");
  await expect(panel(a).getByLabel("Tingkat keparahan")).toHaveCount(0);
});

test("unknown key says not found, and the panel is full screen on a phone", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  const created = await createItem(ctx.request, project.id, "Di ponsel");
  await p.goto(`/p/${project.key}?item=${project.key}-99`);
  await expect(panel(p).getByText("Task tidak ditemukan")).toBeVisible();

  await p.goto(`/p/${project.key}?item=${created.key}`);
  await expect(panel(p).getByRole("textbox", { name: "Judul" })).toHaveValue("Di ponsel");
  const box = await panel(p).boundingBox();
  expect(box?.width).toBe(390);
  await panel(p).getByRole("button", { name: "Tutup" }).click();
  await expect(panel(p)).toBeHidden();
  await ctx.close();
});

test("unsaved description is never dropped silently", async ({ a, project }) => {
  await seed(a, project, "Draf penting");
  await openPanel(a, project, "Draf penting");
  await typeInEditor(a, "Jangan hilang");

  // Esc inside the editor keeps the panel and the text.
  await a.keyboard.press("Escape");
  await expect(panel(a)).toBeVisible();
  await expect(editorOf(a)).toContainText("Jangan hilang");

  // Closing asks first; "Lanjut menyunting" returns to the text.
  await panel(a).getByRole("button", { name: "Tutup" }).click();
  const confirm = a.getByRole("dialog", { name: "Buang perubahan deskripsi?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Lanjut menyunting" }).click();
  await expect(confirm).toBeHidden();
  await expect(a).toHaveURL(/item=/);
  await expect(editorOf(a)).toContainText("Jangan hilang");

  // Esc from outside the editor asks too; "Buang" closes, and the URL has no dangling "?".
  await panel(a).getByRole("textbox", { name: "Judul" }).focus();
  await a.keyboard.press("Escape");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Buang" }).click();
  await expect(panel(a)).toBeHidden();
  expect(new URL(a.url()).search).toBe("");
  expect(a.url().endsWith("?")).toBe(false);
});

test("due date saves once, on Enter, not per typed digit", async ({ a, project }) => {
  const item = await seed(a, project, "Tenggat");
  await openPanel(a, project, "Tenggat");
  await openSection(panel(a), "Aktivitas");
  const due = panel(a).getByLabel("Tenggat");
  await due.focus();
  await a.keyboard.type("12252026"); // mm/dd/yyyy: the year arrives one digit at a time
  const log = panel(a).getByRole("list", { name: "Daftar aktivitas" });
  await expect(log.getByText(/tenggat/)).toHaveCount(0);
  await a.keyboard.press("Enter");
  await expect(log.getByText(`${ADMIN_NAME} menetapkan tenggat 25 Des 2026`)).toBeVisible();

  const stored = await (await a.request.get(`/api/items/${item.id}`)).json();
  expect(stored.item.due_date.slice(0, 10)).toBe("2026-12-25");
  expect(stored.activity.filter((r: { kind: string }) => r.kind === "due_changed")).toHaveLength(1);
});

test("delete a task from the panel: it leaves both boards live", async ({ a, b, project }) => {
  const item = await seed(a, project, "Tugas yang dihapus");
  // b is a member of the (public) project and watches the board.
  await b.goto(`/p/${project.key}`);
  await expect(cardIn(b, "To Do", "Tugas yang dihapus")).toBeVisible();
  await live(b);

  await openPanel(a, project, "Tugas yang dihapus");
  await panel(a).getByRole("button", { name: `Aksi lain untuk ${item.key}` }).click();
  await a.getByRole("menuitem", { name: "Hapus task" }).click();
  const confirm = a.getByRole("dialog", { name: `Hapus ${item.key}?` });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("Task akan hilang dari papan untuk semua orang.");
  // Batal keeps everything.
  await confirm.getByRole("button", { name: "Batal" }).click();
  await expect(confirm).toBeHidden();
  await expect(editorOf(a)).toBeVisible();

  await panel(a).getByRole("button", { name: `Aksi lain untuk ${item.key}` }).click();
  await a.getByRole("menuitem", { name: "Hapus task" }).click();
  await a.getByRole("dialog", { name: `Hapus ${item.key}?` }).getByRole("button", { name: "Hapus", exact: true }).click();

  await expect(a.getByRole("dialog")).toHaveCount(0); // the panel closed
  await expect(a).not.toHaveURL(/item=/);
  await expect(cardIn(a, "To Do", "Tugas yang dihapus")).toHaveCount(0);
  await expect(cardIn(b, "To Do", "Tugas yang dihapus")).toHaveCount(0);
  expect((await a.request.get(`/api/items/${item.id}`)).status()).toBe(404);
});

test("a failed delete puts the card back and says why", async ({ a, project }) => {
  const item = await seed(a, project, "Tugas gagal dihapus");
  await openPanel(a, project, "Tugas gagal dihapus");
  await a.route(`**/api/items/${item.id}`, (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "Terjadi kesalahan" } }) })
      : route.fallback(),
  );
  await panel(a).getByRole("button", { name: `Aksi lain untuk ${item.key}` }).click();
  await a.getByRole("menuitem", { name: "Hapus task" }).click();
  const confirm = a.getByRole("dialog", { name: `Hapus ${item.key}?` });
  await confirm.getByRole("button", { name: "Hapus", exact: true }).click();
  await expect(confirm.getByRole("alert")).toHaveText("Terjadi kesalahan");
  await confirm.getByRole("button", { name: "Batal" }).click();
  await expect(editorOf(a)).toBeVisible();
  await a.keyboard.press("Escape");
  await expect(cardIn(a, "To Do", "Tugas gagal dihapus")).toBeVisible();
});
