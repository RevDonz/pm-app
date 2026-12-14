import { expect, test as base, type APIRequestContext, type Browser, type Page, type WebSocketRoute } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, collectCspViolations, createMember, createProject, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";

// The page editor in real browsers against the real api and collab (spec §5.6.9). A is the admin, B a member.
let adminState: StorageState;
let member: E2EUser;

interface Person {
  page: Page;
  /** Uncaught errors, console errors and CSP violations of this browser. */
  problems(): Promise<string[]>;
  /**
   * "network": cuts this browser off collab (its sockets close, new ones fail) and from everything else.
   * "collab": the rest of the network works, only the collab server cannot be reached. null: all is back.
   */
  offline(what: "network" | "collab" | null): Promise<void>;
}

async function person(browser: Browser, state: StorageState): Promise<Person> {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: state, viewport: { width: 1440, height: 900 } });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await ctx.newPage();
  const errors: string[] = [];
  let cut = false;
  const open = new Set<WebSocketRoute>();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    // A cut connection is logged by the browser itself.
    if (m.type() === "error" && !cut) errors.push(`console: ${m.text()}`);
  });
  const csp = await collectCspViolations(page);
  await page.routeWebSocket(/\/collab/, (ws) => {
    if (cut) return void ws.close();
    const server = ws.connectToServer();
    open.add(ws);
    ws.onClose(() => {
      open.delete(ws);
      void server.close();
    });
  });
  return {
    page,
    problems: async () => [...errors, ...(await csp())],
    offline: async (what) => {
      cut = what !== null;
      await ctx.setOffline(what === "network");
      if (what === null) return;
      for (const ws of open) await ws.close();
      open.clear();
    },
  };
}

const test = base.extend<{ a: Person; b: Person; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    const project = await createProject(ctx.request, "E");
    await provide(project);
    await ctx.request.post(`/api/projects/${project.id}/unarchive`, { headers: { Origin: ORIGIN } });
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const p = await person(browser, adminState);
    await provide(p);
    await p.page.context().close();
  },
  b: async ({ browser }, provide) => {
    const p = await person(browser, member.state);
    await provide(p);
    await p.page.context().close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Intan");
});

async function newPage(request: APIRequestContext, projectId: string, title: string): Promise<string> {
  const res = await request.post(`/api/projects/${projectId}/pages`, { headers: { Origin: ORIGIN }, data: { title } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).page.id;
}

const box = (p: Person) => p.page.getByRole("textbox", { name: "Isi halaman" });
const saved = (p: Person) => expect(p.page.locator('[data-editor-status="saved"]')).toBeVisible({ timeout: 20_000 });
/** The lines of the editor, without the names on other people's carets. */
const lines = (p: Person) =>
  box(p).evaluate((root) =>
    [...root.querySelectorAll("p")].map((line) => {
      const copy = line.cloneNode(true) as HTMLElement;
      copy.querySelectorAll("[data-caret], img").forEach((e) => e.remove());
      return copy.textContent!.replaceAll("⁠", "");
    }),
  );
type Node = { type: string; text?: string; content?: Node[] };
/** The lines of the page as the api has stored it. */
async function stored(p: Person, pageId: string): Promise<string[]> {
  const res = await p.page.request.get(`/api/pages/${pageId}`);
  expect(res.status()).toBe(200);
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.type === "paragraph") out.push((n.content ?? []).map((c) => c.text ?? "").join(""));
    else n.content?.forEach(walk);
  };
  const { content } = (await res.json()) as { content: Node | null };
  if (content) walk(content);
  return out;
}
const count = (all: string[], letter: string) => all.join("").split(letter).length - 1;

async function openBoth(a: Person, b: Person, project: TestProject, pageId: string) {
  for (const p of [a, b]) {
    await p.page.goto(`/p/${project.key}/pages/${pageId}`);
    await expect(box(p)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
    await saved(p);
  }
}
/** The caret at the end of the last line. */
async function toEnd(p: Person) {
  await box(p).locator("p").last().click();
  await p.page.keyboard.press("End");
}

test("two signed-in browsers edit one page together, also on the same new line; both and the api end up the same", async ({ a, b, project }) => {
  const id = await newPage(a.page.request, project.id, "Notulen");
  await openBoth(a, b, project, id);

  await box(a).click();
  await a.page.keyboard.type("Agenda rapat");
  await expect.poll(() => lines(b)).toEqual(["Agenda rapat"]);
  await expect(b.page.locator("[data-caret]")).toHaveCount(1);

  // A new, empty line, then both type on it at the same moment.
  await a.page.keyboard.press("Enter");
  await expect.poll(() => lines(b)).toEqual(["Agenda rapat", ""]);
  await toEnd(b);
  await Promise.all([a.page.keyboard.type("x".repeat(40), { delay: 15 }), b.page.keyboard.type("z".repeat(40), { delay: 15 })]);
  await expect.poll(async () => [count(await lines(a), "x"), count(await lines(a), "z")]).toEqual([40, 40]);
  await expect.poll(async () => JSON.stringify(await lines(b))).toBe(JSON.stringify(await lines(a)));
  expect(await lines(a)).toHaveLength(2); // both on the one new line
  await saved(a);
  await saved(b);
  await expect.poll(() => stored(a, id), { timeout: 20_000 }).toEqual(await lines(a));

  await b.page.reload();
  await expect.poll(() => lines(b), { timeout: 30_000 }).toEqual(await lines(a));
  expect(await a.problems()).toEqual([]);
  expect(await b.problems()).toEqual([]);
});

test("text typed offline arrives after reconnecting, also on the line a colleague typed on meanwhile, and after leaving the page and coming back", async ({ a, b, project }) => {
  const id = await newPage(a.page.request, project.id, "Catatan");
  await newPage(a.page.request, project.id, "Halaman lain");
  await openBoth(a, b, project, id);
  await box(a).click();
  await a.page.keyboard.type("Awal");
  await a.page.keyboard.press("Enter");
  await expect.poll(() => lines(b)).toEqual(["Awal", ""]);
  await saved(a);

  await a.offline("network");
  await expect(a.page.locator('[data-editor-status="saved"]')).toHaveCount(0);
  // Both on the same empty line, neither seeing the other.
  await a.page.keyboard.type("x".repeat(12));
  await toEnd(b);
  await b.page.keyboard.type("z".repeat(12));
  await saved(b);
  expect(count(await lines(b), "x")).toBe(0);

  // A link while offline would load a new document: the browser asks first, and staying keeps the text.
  const asked: string[] = [];
  a.page.once("dialog", (d) => {
    asked.push(d.type());
    void d.dismiss();
  });
  const here = a.page.url();
  await a.page.getByRole("link", { name: "Halaman lain", exact: true }).click();
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  expect(a.page.url()).toBe(here);
  expect(count(await lines(a), "x")).toBe(12);

  // Only collab still away: to another page of the project and back. The text is still there.
  await a.offline("collab");
  await a.page.getByRole("link", { name: "Halaman lain", exact: true }).click();
  await expect(a.page.getByRole("heading", { name: "Halaman lain" })).toBeAttached();
  await a.page.getByRole("link", { name: "Catatan", exact: true }).click();
  await expect.poll(async () => count(await lines(a), "x")).toBe(12);

  await a.offline(null);
  for (const p of [a, b]) await expect.poll(async () => [count(await lines(p), "x"), count(await lines(p), "z")], { timeout: 30_000 }).toEqual([12, 12]);
  await expect.poll(async () => JSON.stringify(await lines(b))).toBe(JSON.stringify(await lines(a)));
  expect(await lines(a)).toHaveLength(2);
  await saved(a);
  await expect.poll(() => stored(a, id), { timeout: 20_000 }).toEqual(await lines(a));
  // The console of the cut browser is not held against it (failed requests); b's must be clean.
  expect(await b.problems()).toEqual([]);
});

test("Riwayat shows what was there before a large deletion and copies it", async ({ a, project }) => {
  const id = await newPage(a.page.request, project.id, "Kebijakan");
  await a.page.goto(`/p/${project.key}/pages/${id}`);
  await expect(box(a)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  const menu = a.page.getByRole("button", { name: "Aksi halaman" });

  await menu.click();
  await a.page.getByRole("menuitem", { name: "Riwayat" }).click();
  const sheet = a.page.getByRole("dialog", { name: "Riwayat" });
  await expect(sheet.getByText(/^Belum ada riwayat\./)).toBeVisible();
  await a.page.keyboard.press("Escape");
  await expect(menu).toBeFocused();

  const text = "Cuti diajukan paling lambat tujuh hari sebelumnya.";
  await box(a).click();
  await a.page.keyboard.type(text);
  await expect.poll(() => stored(a, id), { timeout: 20_000 }).toEqual([text]);
  // Cutting more than half of the text keeps the old one.
  await a.page.keyboard.press("Control+a");
  await a.page.keyboard.press("Backspace");
  await expect.poll(async () => (await stored(a, id)).join(""), { timeout: 20_000 }).toBe("");

  await menu.click();
  await a.page.getByRole("menuitem", { name: "Riwayat" }).click();
  await expect(sheet.locator("[data-revision]")).toHaveCount(1);
  await sheet.locator("[data-revision]").click();
  await expect(sheet.getByText(text)).toBeVisible();
  await sheet.getByRole("button", { name: "Salin isi sebagai teks" }).click();
  await expect.poll(() => a.page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  await a.page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(menu).toBeFocused();
  expect(await a.problems()).toEqual([]);
});

test("Hapus halaman from the open page: the colleague is told who did it; Urungkan and the trash bring it back with its text", async ({ a, b, project }) => {
  const id = await newPage(a.page.request, project.id, "Rencana");
  await openBoth(a, b, project, id);
  await box(a).click();
  await a.page.keyboard.type("Isi rencana");
  await expect.poll(() => lines(b)).toEqual(["Isi rencana"]);
  await saved(a);

  // B did not make the page: the menu says why not.
  await b.page.getByRole("button", { name: "Aksi halaman" }).click();
  await expect(b.page.getByRole("menuitem", { name: /^Hapus halaman/ })).toHaveAttribute("aria-disabled", "true");
  await b.page.keyboard.press("Escape");

  const menu = a.page.getByRole("button", { name: "Aksi halaman" });
  const ask = a.page.getByRole("dialog", { name: 'Hapus halaman "Rencana"?' });
  await menu.click();
  await a.page.getByRole("menuitem", { name: "Hapus halaman" }).click();
  await expect(ask).toContainText("sedang membuka halaman ini.");
  await ask.getByRole("button", { name: "Batal" }).click();
  await expect(menu).toBeFocused();

  await menu.click();
  await a.page.getByRole("menuitem", { name: "Hapus halaman" }).click();
  await ask.getByRole("button", { name: "Hapus" }).click();
  await expect(a.page).toHaveURL(new RegExp(`/p/${project.key}/pages$`));
  await expect(a.page.locator("[data-snackbar]")).toContainText('"Rencana" dipindah ke Sampah.');
  await expect(a.page.getByRole("alertdialog")).toHaveCount(0); // not the one who deleted
  const gone = b.page.getByRole("alertdialog", { name: "Halaman ini dipindah ke Sampah" });
  await expect(gone).toContainText("Admin E2E menghapus halaman ini.");

  await a.page.getByRole("button", { name: "Urungkan" }).click();
  await expect(a.page.getByRole("link", { name: "Rencana", exact: true })).toBeVisible();
  await a.page.getByRole("link", { name: "Rencana", exact: true }).click();
  await expect.poll(() => lines(a), { timeout: 30_000 }).toEqual(["Isi rencana"]);

  // Deleted again: this time restored from the trash.
  await menu.click();
  await a.page.getByRole("menuitem", { name: "Hapus halaman" }).click();
  await ask.getByRole("button", { name: "Hapus" }).click();
  await a.page.getByRole("link", { name: "Sampah (1)" }).click();
  await a.page.getByRole("button", { name: /^Pulihkan/ }).click();
  await b.page.goto(`/p/${project.key}/pages/${id}`);
  await expect.poll(() => lines(b), { timeout: 30_000 }).toEqual(["Isi rencana"]);
  expect(await a.problems()).toEqual([]);
});

test("an archived project: the open page turns read-only and keeps what was just typed; no Hapus halaman", async ({ a, project }) => {
  const id = await newPage(a.page.request, project.id, "Arsip lama");
  await a.page.goto(`/p/${project.key}/pages/${id}`);
  await expect(box(a)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  const watcher = await a.page.context().newPage();
  await watcher.goto(`/p/${project.key}/pages/${id}`);
  await expect(watcher.getByRole("textbox", { name: "Isi halaman" })).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  await a.page.bringToFront();
  await box(a).click();
  await a.page.keyboard.type("sebelum diarsipkan");
  // Sent (keys go out in batches, at most 210 ms later), not stored yet: the save follows 2 s after the typing.
  await expect(watcher.getByRole("textbox", { name: "Isi halaman" })).toContainText("sebelum diarsipkan");
  expect(await stored(a, id), "the save 2 s after typing came first: this run proves nothing").toEqual([]);
  const res = await a.page.request.post(`/api/projects/${project.id}/archive`, { headers: { Origin: ORIGIN } });
  expect(res.status()).toBe(200);
  await expect(a.page.locator('[data-page-editor="read"]')).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => stored(a, id), { timeout: 20_000 }).toEqual(["sebelum diarsipkan"]);
  await a.page.getByRole("button", { name: "Aksi halaman" }).click();
  await expect(a.page.getByRole("menuitem")).toHaveText(["Bagikan", "Riwayat", "Salin tautan", "Unduh Markdown", "Unduh Teks (.txt)", "Cetak / Simpan PDF"]); // Bagikan stays, to switch a link off; exporting is reading
});
