import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, cardIn, createItem, createProject, live, ORIGIN, snapshot, statusNamed, WIDE, type StorageState, type TestProject } from "./helpers";

// Keyboard shortcuts and the "?" overlay (spec §5.11, Task 37).
let adminState: StorageState;

const PHONE = { width: 390, height: 844 };

/** A WIB calendar day `offset` days from today, YYYY-MM-DD. */
function wibDay(offset: number): string {
  return new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
}

const test = base.extend<{ a: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "S"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const palette = (p: Page) => p.locator("[data-palette]");
const help = (p: Page) => p.getByRole("dialog", { name: "Pintasan keyboard" });
const todoQuickAdd = (p: Page) => p.getByRole("combobox", { name: "Tambah task di To Do" });
const heading = (p: Page) => p.locator("[data-panel-heading]");

async function seed(p: Page, project: TestProject, title: string, status = "To Do") {
  const snap = await snapshot(p.request, project.id);
  return createItem(p.request, project.id, title, statusNamed(snap, status).id);
}

/** The board, live and hydrated (a key pressed before that reaches only the browser). */
async function board(p: Page, project: TestProject) {
  await p.goto(`/p/${project.key}`);
  await live(p);
  await expect(todoQuickAdd(p)).toBeEnabled();
}

async function openCard(p: Page, title: string, key: string) {
  await cardIn(p, "To Do", title).click();
  await expect(heading(p)).toHaveText(key);
}

test("shortcuts never fire while typing in an input or the editor", async ({ a, project }) => {
  const it = await seed(a, project, "Rapikan catatan rapat");
  await board(a, project);

  // The filter's search box: every key is text.
  const search = a.getByRole("searchbox", { name: "Cari task" });
  await search.click();
  await a.keyboard.type("n?gas/");
  await expect(search).toHaveValue("n?gas/");
  await expect(search).toBeFocused();
  await expect(help(a)).toHaveCount(0);
  await expect(palette(a)).toHaveCount(0);
  await search.fill("");

  // The description editor (TipTap, contenteditable) inside the open panel.
  await openCard(a, "Rapikan catatan rapat", it.key);
  await a.getByRole("dialog").getByRole("textbox", { name: "Deskripsi" }).click();
  const editor = a.locator('[role="dialog"] [contenteditable="true"]').first();
  await expect(editor).toBeFocused();
  await a.keyboard.type("s n ? g a i p l");
  await expect(editor).toContainText("s n ? g a i p l");
  await expect(editor).toBeFocused();
  await expect(palette(a)).toHaveCount(0);
  await expect(help(a)).toHaveCount(0);
  // Still the same task, still open: N did not close the panel, G A did not leave for the archive.
  await expect(heading(a)).toHaveText(it.key);
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}\\?.*item=${it.key}`));
});

test("S with a panel open opens 'Ubah status ›'", async ({ a, project }) => {
  const first = await seed(a, project, "Perbarui harga paket");
  await seed(a, project, "Kartu yang disorot");
  await board(a, project);
  // (Measured before the panel opens: the modal hides the board from the accessibility tree.)
  const hovered = (await cardIn(a, "To Do", "Kartu yang disorot").boundingBox())!;
  await openCard(a, "Perbarui harga paket", first.key);

  // The panel's task, not the card under the mouse.
  await a.mouse.move(hovered.x + hovered.width / 2, hovered.y + hovered.height / 2);
  await a.keyboard.press("s");
  await expect(palette(a)).toContainText("Ubah status ›");
  const combobox = palette(a).getByRole("combobox");
  await expect(combobox).toBeFocused();
  await combobox.fill("In Progress");
  await combobox.press("Enter");
  await expect(palette(a)).toHaveCount(0);
  await expect(heading(a)).toBeFocused();
  await expect(a.getByRole("dialog").locator("header")).toContainText("In Progress");

  // I: "Tugaskan ke saya" runs at once; once assigned, I says so.
  await a.keyboard.press("i");
  await expect(async () => {
    await a.keyboard.press("i");
    await expect(a.locator("[data-palette-notice]")).toContainText(`${first.key} sudah ditugaskan ke Anda.`, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  // P: the priority level, Esc goes up a level and then closes.
  await a.keyboard.press("p");
  await expect(palette(a)).toContainText("Ubah prioritas ›");
  await a.keyboard.press("Escape");
  await expect(palette(a)).not.toContainText("Ubah prioritas ›");
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);

  // Without a panel S, A, I, P and L do nothing.
  await a.keyboard.press("Escape");
  await expect(heading(a)).toHaveCount(0);
  await expect(cardIn(a, "To Do", "Kartu yang disorot")).toBeVisible(); // the hovered card did not move
  await a.keyboard.press("s");
  await expect(palette(a)).toHaveCount(0);
});

test("N with a panel open closes it and focuses the quick add", async ({ a, project }) => {
  const it = await seed(a, project, "Siapkan materi pelatihan");
  await board(a, project);
  await openCard(a, "Siapkan materi pelatihan", it.key);

  await a.keyboard.press("n");
  await expect(heading(a)).toHaveCount(0);
  await expect(todoQuickAdd(a)).toBeFocused();
  await expect(todoQuickAdd(a)).toHaveValue("");

  // With an unsent comment the panel asks first; "Buang" closes it and the quick add still gets focus.
  await openCard(a, "Siapkan materi pelatihan", it.key);
  await a.getByRole("dialog").getByRole("textbox", { name: "Komentar baru" }).click();
  await a.keyboard.type("draf komentar");
  await heading(a).focus();
  await a.keyboard.press("n");
  const prompt = a.getByRole("dialog", { name: "Buang komentar yang belum dikirim?" });
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Buang" }).click();
  await expect(heading(a)).toHaveCount(0);
  await expect(todoQuickAdd(a)).toBeFocused();
});

test("G then A goes to the archive and A is not also 'Tugaskan ke'; G then B comes back", async ({ a, project }) => {
  const it = await seed(a, project, "Tutup tiket lama");
  await board(a, project);
  await openCard(a, "Tutup tiket lama", it.key);
  await a.keyboard.press("g");
  await a.keyboard.press("a");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}/archive`));
  await expect(palette(a)).toHaveCount(0);

  await live(a);
  await a.keyboard.press("g");
  await a.keyboard.press("b");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}\\?view=board`));
  await expect(todoQuickAdd(a)).toBeVisible();
});

test("G then H goes to Halaman; 'Halaman baru' in the palette makes a page and opens it with the focus in it", async ({ a, project }) => {
  await board(a, project);
  await a.keyboard.press("g");
  await a.keyboard.press("h");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}/pages$`));
  await expect(a.getByText(/^Belum ada halaman/)).toBeVisible();

  await board(a, project);
  await a.keyboard.press("Control+k");
  await a.keyboard.type("halaman baru");
  await expect(palette(a).getByRole("option", { name: "Halaman baru", exact: true })).toHaveAttribute("aria-selected", "true");
  await a.keyboard.press("Enter");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}/pages/[0-9a-f-]{36}$`));
  await expect(a.locator("main :focus")).toHaveCount(1);
});

test("/ focuses the filter search, or opens the palette on a page without one", async ({ a, project }) => {
  await board(a, project);
  await a.keyboard.press("/");
  await expect(a.getByRole("searchbox", { name: "Cari task" })).toBeFocused();
  await expect(a.getByRole("searchbox", { name: "Cari task" })).toHaveValue("");

  await a.goto(`/p/${project.key}/cycles`);
  await live(a);
  await a.keyboard.press("/");
  await expect(palette(a).getByRole("combobox")).toBeFocused();
});

test("the ? overlay passes axe", async ({ a, project }) => {
  await board(a, project);
  await a.keyboard.press("?");
  await expect(help(a)).toBeVisible();
  await expect(help(a).getByRole("heading", { name: "Navigasi (G lalu …)" })).toBeVisible();
  await expect(help(a)).toContainText("Ctrl K selalu membuka palet, juga di dalam editor.");

  for (const scheme of ["light", "dark"] as const) {
    await a.evaluate((t) => (document.documentElement.dataset.theme = t), scheme);
    const result = await new AxeBuilder({ page: a }).include("[role=dialog]").analyze();
    expect(result.violations, `${scheme}: ${JSON.stringify(result.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })))}`).toEqual([]);
  }

  // Esc closes it and focus goes back where it was; the palette offers it too.
  await a.keyboard.press("Escape");
  await expect(help(a)).toHaveCount(0);
  await a.keyboard.press("Control+k");
  await palette(a).getByRole("combobox").fill("pintasan");
  await palette(a).getByRole("combobox").press("Enter");
  await expect(help(a)).toBeVisible();

  // Its link leads to the setting.
  await help(a).getByRole("link", { name: "Atur pintasan satu tombol" }).click();
  await expect(a).toHaveURL(/\/settings#pintasan$/);
  await expect(help(a)).toHaveCount(0);
  await expect(a.getByRole("switch", { name: "Pintasan satu tombol" })).toBeChecked();
});

test("Ctrl+K over the ? overlay: Esc closes the palette first, then the overlay", async ({ a, project }) => {
  await board(a, project);
  await a.keyboard.press("?");
  await expect(help(a)).toBeVisible();
  await a.keyboard.press("Control+k");
  await expect(palette(a)).toBeVisible();
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);
  await expect(help(a)).toBeVisible();
  await a.keyboard.press("Escape");
  await expect(help(a)).toHaveCount(0);
});

test("N on a cycle page with a task open: the panel closes, then the cycle's quick add (or, in an ended cycle, the board's) gets focus", async ({ a, project }) => {
  const res = await a.request.post(`/api/projects/${project.id}/cycles`, {
    headers: { Origin: ORIGIN },
    data: { name: "Sprint pintasan", start_date: wibDay(-1), end_date: wibDay(10) },
  });
  expect(res.status(), await res.text()).toBe(201);
  const cycle = await res.json();
  const snap = await snapshot(a.request, project.id);
  const made = await a.request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title: "Task di siklus", status_id: statusNamed(snap, "To Do").id, cycle_id: cycle.id },
  });
  expect(made.status()).toBe(201);
  const it = await made.json();
  const cyclePage = `/p/${project.key}/cycles/${cycle.id}`;

  // An open cycle: its own list quick add (the panel's inputs are not the page's).
  await a.goto(`${cyclePage}?item=${it.key}`);
  await live(a);
  await expect(heading(a)).toHaveText(it.key);
  await a.keyboard.press("n");
  await expect(heading(a)).toHaveCount(0);
  await expect(a.getByRole("combobox", { name: "Tambah task", exact: true })).toBeFocused();
  await expect(a).toHaveURL(new RegExp(`/cycles/${cycle.id}`));

  // An ended cycle takes no new tasks and has no quick add: after the panel closes, N goes to the board.
  const ended = await a.request.patch(`/api/cycles/${cycle.id}`, { headers: { Origin: ORIGIN }, data: { start_date: wibDay(-14), end_date: wibDay(-1) } });
  expect(ended.status(), await ended.text()).toBeLessThan(300);
  await a.goto(`${cyclePage}?item=${it.key}`);
  await live(a);
  await expect(heading(a)).toHaveText(it.key);
  await expect(a.getByRole("combobox", { name: "Tambah task", exact: true })).toHaveCount(0);
  await a.keyboard.press("n");
  await expect(heading(a)).toHaveCount(0);
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}$`));
  await expect(todoQuickAdd(a)).toBeFocused();
});

test("A and I work in the Intake page's split view (an inline panel, not a dialog)", async ({ a, project }) => {
  const res = await a.request.post(`/api/projects/${project.id}/items`, { headers: { Origin: ORIGIN }, data: { title: "Permintaan akses", intake: true } });
  expect(res.status(), await res.text()).toBe(201);
  const req = await res.json();
  await a.setViewportSize({ width: 1440, height: 900 });
  await a.goto(`/p/${project.key}/intake?item=${req.key}`);
  await live(a);
  await expect(a.locator("[data-intake-panel]").getByRole("heading", { name: req.key })).toBeVisible();
  await expect(a.getByRole("dialog")).toHaveCount(0);
  await a.locator("main").getByRole("heading", { level: 2 }).first().click(); // focus on the page, not in a field

  await a.keyboard.press("a");
  await expect(palette(a)).toContainText("Tugaskan ke ›");
  await a.keyboard.press("Escape");
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);
  // S: a request has no status yet, so nothing opens.
  await a.keyboard.press("s");
  await expect(palette(a)).toHaveCount(0);
  await a.keyboard.press("i");
  await expect(async () => {
    await a.keyboard.press("i");
    await expect(a.locator("[data-palette-notice]")).toContainText(`${req.key} sudah ditugaskan ke Anda.`, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
});

// An archived task's panel keeps a read-only task scope in the palette (its link only: "Salin tautan task"), and
// so does any task of an archived project: S, A and I are not offered there, so they open nothing and change nothing.
test("S, A and I do nothing on an archived task or in an archived project", async ({ a, project }) => {
  const snap = await snapshot(a.request, project.id);
  const done = await seed(a, project, "Sudah diarsipkan");
  const mv = await a.request.post(`/api/items/${done.id}/move`, { headers: { Origin: ORIGIN }, data: { status_id: statusNamed(snap, "Done").id } });
  expect(mv.status(), await mv.text()).toBeLessThan(300);
  const open = await seed(a, project, "Di proyek arsip");

  /** S, A and I change nothing; then ? opens the overlay, so the keys before it were handled (not still on their way). */
  const nothing = async () => {
    for (const k of ["s", "a", "i"]) await a.keyboard.press(k);
    await a.keyboard.press("?");
    await expect(help(a)).toBeVisible();
    await expect(palette(a)).toHaveCount(0);
    await expect(a.locator("[data-palette-notice]")).toHaveCount(0);
    await a.keyboard.press("Escape");
    await expect(help(a)).toHaveCount(0);
  };

  // The task open in the panel, live: S works on it (so the shortcuts are wired for this very panel).
  await a.goto(`/p/${project.key}?item=${done.key}`);
  await live(a);
  await expect(heading(a)).toHaveText(done.key);
  await a.keyboard.press("s");
  await expect(palette(a)).toContainText("Ubah status ›");
  await a.keyboard.press("Escape");
  await expect(palette(a)).not.toContainText("Ubah status ›");
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);
  await expect(heading(a)).toHaveText(done.key);
  // Archived under the open panel: the panel turns read-only in place (lookup copy, banner) and S, A, I do nothing.
  const ar = await a.request.post(`/api/items/${done.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(ar.status(), await ar.text()).toBe(200);
  await expect(a.locator("[data-archived-banner]")).toBeVisible();
  await nothing();
  // And opened archived from a fresh load.
  await a.goto(`/p/${project.key}?item=${done.key}`);
  await live(a);
  await expect(a.locator("[data-archived-banner]")).toBeVisible();
  await nothing();
  // Ctrl+K still offers the archived task's link (the panel's lookup copy), and no write.
  await a.keyboard.press("Control+k");
  await expect(palette(a).getByRole("option", { name: /Salin tautan task/ })).toBeVisible();
  await expect(palette(a).getByRole("option", { name: /Ubah status|Tugaskan|Hapus task|Arsipkan/ })).toHaveCount(0);
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);

  const pa = await a.request.post(`/api/projects/${project.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(pa.status(), await pa.text()).toBe(200);
  try {
    await a.goto(`/p/${project.key}?item=${open.key}`);
    await live(a);
    await expect(heading(a)).toHaveText(open.key);
    await nothing();
    const after = (await snapshot(a.request, project.id)).items.find((x) => x.id === open.id) as { assignee_ids?: string[] } | undefined;
    expect(after?.assignee_ids ?? []).toEqual([]);
  } finally {
    await a.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
  }
});

test("the ? overlay at 390 px passes axe", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, hasTouch: true });
  const p = await ctx.newPage();
  await p.goto(`/p/${project.key}`);
  await live(p);
  await p.getByRole("button", { name: "Cari atau jalankan perintah" }).click();
  await palette(p).getByRole("combobox").fill("pintasan");
  await palette(p).getByRole("combobox").press("Enter");
  await expect(help(p)).toBeVisible();
  const result = await new AxeBuilder({ page: p }).include("[role=dialog]").analyze();
  expect(result.violations.map((v) => v.id)).toEqual([]);
  // Nothing runs off the screen.
  const box = (await help(p).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  await ctx.close();
});

test("single-key shortcuts can be switched off; Ctrl+K and Esc still work", async ({ a, project }) => {
  await a.goto("/settings");
  await live(a);
  const toggle = a.getByRole("switch", { name: "Pintasan satu tombol" });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  expect(await a.evaluate(() => localStorage.getItem("pm-shortcuts"))).toBe("off");

  await board(a, project);
  await a.keyboard.press("n");
  await expect(todoQuickAdd(a)).not.toBeFocused();
  await a.keyboard.press("?");
  await expect(help(a)).toHaveCount(0);
  await a.keyboard.press("/");
  await expect(palette(a)).toHaveCount(0);
  await a.keyboard.press("g");
  await a.keyboard.press("c");
  await expect(a).toHaveURL(new RegExp(`/p/${project.key}$`));

  // Ctrl+K and Esc are not single keys: they keep working.
  await a.keyboard.press("Control+k");
  await expect(palette(a).getByRole("combobox")).toBeFocused();
  // Handled after the single keys above, so a ? that had wrongly opened the overlay would show by now.
  await expect(help(a)).toHaveCount(0);
  await a.keyboard.press("Escape");
  await expect(palette(a)).toHaveCount(0);

  // The palette still opens the overlay, and it says the switch is off.
  await a.keyboard.press("Control+k");
  await palette(a).getByRole("combobox").fill("pintasan");
  await palette(a).getByRole("combobox").press("Enter");
  await expect(help(a)).toContainText("Pintasan satu tombol sedang mati di perangkat ini.");
  await a.keyboard.press("Escape");

  // Back on: N works again (per device, so this page's storage is all there is to reset).
  await a.goto("/settings");
  await live(a);
  await toggle.check();
  await board(a, project);
  await a.keyboard.press("n");
  await expect(todoQuickAdd(a)).toBeFocused();
});

// Axe on whole pages (not only the overlay): the board, a project tab page and Settings, at 1280 and 390, light and dark.
// Pins the fixes of Task 37's sweep: the phone tab chip contrast (ProjectTabs), the sidebar search button's and
// the user menu's names (label-content-name-mismatch), the settings theme choice contrast.
for (const [view, size] of [
  ["1280", { width: 1280, height: 800 }],
  ["390", PHONE],
] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`axe: board, Siklus and Settings at ${view} ${theme}`, async ({ browser, project }) => {
      const phone = view === "390";
      const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: size, colorScheme: theme, isMobile: phone, hasTouch: phone });
      await ctx.addInitScript((t) => localStorage.setItem("pm-theme", t), theme);
      const p = await ctx.newPage();
      try {
        await createItem(p.request, project.id, "Kartu untuk axe", statusNamed(await snapshot(p.request, project.id), "To Do").id);
        for (const url of [`/p/${project.key}`, `/p/${project.key}/cycles`, "/settings"]) {
          await p.goto(url);
          await live(p);
          await expect(p.locator("html")).toHaveAttribute("data-theme", theme);
          if (url === `/p/${project.key}`) await expect(p.locator("main [data-item-id]").first()).toBeAttached();
          const r = await new AxeBuilder({ page: p }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
          expect(
            r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(" ")) })),
            `${url} ${view} ${theme}`,
          ).toEqual([]);
        }
      } finally {
        await ctx.close();
      }
    });
  }
}
