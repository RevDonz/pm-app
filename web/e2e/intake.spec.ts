import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  createMember,
  createProject,
  live,
  mailsTo,
  ORIGIN,
  snapshot,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// The Intake page (spec §5.5): record a request, accept it into a cycle (the
// other browser's board gets the card), decline it with the requester told by
// email, snooze, reopen, and the split view (≥ 1280 px) against the sheet.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ project: TestProject; a: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "I"));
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
  member = await createMember(browser, adminState, "Rina");
});

const uniq = () => Math.random().toString(36).slice(2, 8);

interface Request {
  id: string;
  key: string;
}

/** A pending request (POST items with intake: true), optionally with a requester email. */
async function record(request: APIRequestContext, project: TestProject, title: string, requesterEmail?: string): Promise<Request> {
  const res = await request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title, intake: true, ...(requesterEmail ? { requester_email: requesterEmail, requester_name: "Sari Pemohon" } : {}) },
  });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function declineViaApi(request: APIRequestContext, id: string): Promise<void> {
  const res = await request.post(`/api/items/${id}/intake/decline`, { headers: { Origin: ORIGIN }, data: { notify_requester: false } });
  expect(res.status(), await res.text()).toBe(200);
}

/** Today's WIB date plus `days`, "YYYY-MM-DD". */
function wibDate(days: number): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const WEEKDAYS = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const weekdayDayMonth = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

const row = (p: Page, key: string) => p.locator(`[data-intake-row="${key}"]`);
const tab = (p: Page, name: RegExp) => p.getByRole("tab", { name });
const bar = (p: Page, key: string) => p.getByRole("toolbar", { name: `Saring ${key}` });

async function expectMail(to: string, subject: string) {
  await expect.poll(async () => (await mailsTo(to)).map((m) => m.Subject), { message: `email to ${to}`, timeout: 30_000 }).toContain(subject);
}

test("record, accept with a cycle, and the other browser's board shows the card within 1 s", async ({ a, project, browser }) => {
  const cycle = await a.request.post(`/api/projects/${project.id}/cycles`, {
    headers: { Origin: ORIGIN },
    data: { name: "Sprint E2E", start_date: wibDate(-1), end_date: wibDate(13) },
  });
  expect(cycle.status(), await cycle.text()).toBe(201);
  const cycleId: string = (await cycle.json()).id;

  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}`);
    await live(b);

    await a.goto(`/p/${project.key}/intake`);
    await expect(a.getByRole("heading", { name: "Intake" })).toBeVisible();
    await expect(a.getByText("Permintaan yang belum disaring. Terima untuk memasukkannya ke papan.")).toBeVisible();
    await expect(a.getByText("Semua permintaan sudah disaring.")).toBeVisible();
    await live(a);

    // Record: the quick add takes the board's tokens and keeps focus for the next one.
    const quick = a.getByRole("combobox", { name: "Catat permintaan" });
    await expect(quick).toHaveAttribute("placeholder", "Catat permintaan… (Enter)");
    await quick.fill("Akses laporan keuangan !bug");
    await quick.press("Enter");
    const list = a.getByRole("list", { name: "Permintaan menunggu" });
    const link = list.getByRole("link", { name: "Akses laporan keuangan" });
    await expect(link).toBeVisible();
    await expect(quick).toHaveValue("");
    await expect(tab(a, /^Menunggu \(1\)$/)).toHaveAttribute("aria-selected", "true");
    await expect(list.getByRole("listitem").first()).toContainText(/dicatat (baru saja|\d+ menit lalu) oleh Anda/);
    // Not on anyone's board.
    await expect(b.getByRole("link", { name: "Akses laporan keuangan" })).toHaveCount(0);

    // Open it: the split view shows the intake panel with its state in place of the status chip.
    await link.click();
    const panel = a.locator("[data-intake-panel]");
    await expect(panel).toBeVisible();
    const key = (await panel.getByRole("heading", { level: 2 }).textContent())!.trim();
    await expect(panel.locator("[data-intake-chip]")).toHaveText("Menunggu disaring");
    await expect(panel.getByRole("heading", { name: /^Sub-task/ })).toHaveCount(0);
    await expect(panel.getByRole("heading", { name: /^Relasi/ })).toHaveCount(0);

    await bar(a, key).getByRole("button", { name: "Terima" }).click();
    const dialog = a.getByRole("dialog", { name: `Terima ${key} ke papan` });
    await expect(dialog.getByLabel("Status")).toHaveValue((await snapshot(a.request, project.id)).statuses.find((s) => s.name === "To Do")!.id);
    await dialog.getByLabel("Tugaskan ke saya").check();
    await dialog.getByLabel("Siklus").selectOption({ label: "Sprint E2E" });

    // The clock starts at the accept's answer (the write is done; what is measured is its trip to B), with B
    // still live right before: a page compiled on first use in dev or a slow write must not count.
    await live(b);
    const answered = a.waitForResponse((r) => r.url().endsWith("/intake/accept") && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Terima" }).click();
    expect((await answered).status()).toBeLessThan(300);
    const started = Date.now();
    await expect(cardIn(b, "To Do", "Akses laporan keuangan")).toBeVisible({ timeout: 1_000 });
    const elapsed = Date.now() - started;
    console.log(`intake accept → other board: ${elapsed} ms`);
    expect(elapsed).toBeLessThan(1_000);

    await expect(dialog).toBeHidden();
    await expect(a.locator("[data-snackbar]")).toContainText(`${key} diterima ke papan.`);
    await expect(a.getByText("Semua permintaan sudah disaring.")).toBeVisible();
    await expect(tab(a, /^Menunggu \(0\)$/)).toBeVisible();

    const snap = (await snapshot(a.request, project.id)) as unknown as { items: { key: string; cycle_id?: string; assignee_ids: string[] }[] };
    const accepted = snap.items.find((i) => i.key === key)!;
    expect(accepted.cycle_id).toBe(cycleId);
    expect(accepted.assignee_ids).toHaveLength(1);
  } finally {
    await bctx.close();
  }
});

// Spec §8: intake create, decline and snooze reach another browser's Intake page within 1 s (accept: above).
test("the other browser's Intake follows a new request, a decline and a snooze within 1 s", async ({ a, project, browser }) => {
  const bctx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
  const b = await bctx.newPage();
  try {
    await b.goto(`/p/${project.key}/intake`);
    await expect(b.getByText("Semua permintaan sudah disaring.")).toBeVisible();
    await live(b);
    await a.goto(`/p/${project.key}/intake`);
    await expect(a.getByText("Semua permintaan sudah disaring.")).toBeVisible();
    await live(a);

    // Create, from A's quick add.
    const quick = a.getByRole("combobox", { name: "Catat permintaan" });
    await quick.fill("Laporan stok harian");
    const created = a.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}/items`) && r.request().method() === "POST");
    await quick.press("Enter");
    const res = await created;
    expect(res.status(), await res.text()).toBe(201);
    let t0 = Date.now();
    const one: Request = await res.json();
    await expect(row(b, one.key)).toBeVisible({ timeout: 1_000 });
    expect(Date.now() - t0, "B listed the new request (ms after A's answer)").toBeLessThan(1_000);
    await expect(tab(b, /^Menunggu \(1\)$/)).toBeVisible();

    // Decline: it leaves B's Menunggu list.
    await declineViaApi(a.request, one.id);
    t0 = Date.now();
    await expect(row(b, one.key)).toHaveCount(0, { timeout: 1_000 });
    expect(Date.now() - t0, "B dropped the declined request (ms)").toBeLessThan(1_000);
    await expect(b.getByText("Semua permintaan sudah disaring.")).toBeVisible();

    // Snooze: a second request moves from Menunggu to Ditunda on B.
    const two = await record(a.request, project, "Ganti logo struk");
    await expect(row(b, two.key)).toBeVisible({ timeout: 1_000 });
    const snoozed = await a.request.post(`/api/items/${two.id}/intake/snooze`, { headers: { Origin: ORIGIN }, data: { until: wibDate(1) } });
    expect(snoozed.status(), await snoozed.text()).toBeLessThan(300);
    t0 = Date.now();
    await expect(tab(b, /^Ditunda \(1\)$/)).toBeVisible({ timeout: 1_000 });
    expect(Date.now() - t0, "B moved the snoozed request to Ditunda (ms)").toBeLessThan(1_000);
    await expect(row(b, two.key)).toHaveCount(0);
    await tab(b, /^Ditunda/).click();
    await expect(row(b, two.key)).toContainText(`Ditunda sampai ${weekdayDayMonth(wibDate(1))}`);
  } finally {
    await bctx.close();
  }
});

test("decline with a reason notifies the requester (Mailpit)", async ({ a, project }) => {
  const requester = `pemohon-${uniq()}@e2e.test`;
  const req = await record(a.request, project, "Tambah ekspor CSV", requester);

  await a.goto(`/p/${project.key}/intake?item=${req.key}`);
  const panel = a.locator("[data-intake-panel]");
  await expect(panel.locator("[data-intake-chip]")).toHaveText("Menunggu disaring");
  await live(a);

  await bar(a, req.key).getByRole("button", { name: "Tolak" }).click();
  const dialog = a.getByRole("dialog", { name: "Tolak permintaan?" });
  await dialog.getByLabel("Alasan (opsional, dicatat sebagai komentar internal)").fill("Sudah ada di modul laporan");
  const notify = dialog.getByLabel("Beri tahu pemohon lewat email bahwa permintaannya dibatalkan.");
  await expect(notify).toBeChecked();
  await expect(dialog.locator("[data-second-email]")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Tolak" }).click();
  await expect(dialog).toBeHidden();
  await expect(row(a, req.key)).toHaveCount(0);
  await expect(a.locator("[data-snackbar]")).toContainText(`${req.key} ditolak.`);
  await expectMail(requester, `[${req.key}] Permintaan dibatalkan: Tambah ekspor CSV`);

  // The Ditolak tab (from the api) has it, with its reason as an internal comment.
  await tab(a, /^Ditolak$/).click();
  await expect(row(a, req.key)).toBeVisible();
  await row(a, req.key).getByRole("link").click();
  await expect(panel.locator("[data-intake-chip]")).toHaveText("Ditolak");
  await expect(panel.getByRole("list", { name: "Daftar komentar" })).toContainText("Sudah ada di modul laporan");

  // Reopened, then declined again: the requester would get a second email, and the dialog says so.
  await bar(a, req.key).getByRole("button", { name: "Buka lagi" }).click();
  await expect(row(a, req.key)).toHaveCount(0);
  // The open panel never offers Buka lagi again: it reads pending at once (before the echo, too).
  await expect(bar(a, req.key).getByRole("button", { name: "Terima" })).toBeVisible();
  await expect(bar(a, req.key).getByRole("button", { name: "Buka lagi" })).toHaveCount(0);
  await expect(panel.locator("[data-intake-chip]")).toHaveText("Menunggu disaring");
  await tab(a, /^Menunggu/).click();
  await row(a, req.key).getByRole("link").click();
  await expect(panel.locator("[data-intake-chip]")).toHaveText("Menunggu disaring");
  await bar(a, req.key).getByRole("button", { name: "Tolak" }).click();
  await expect(dialog.locator("[data-second-email]")).toHaveText(
    "Permintaan ini pernah ditolak sebelumnya, jadi pemohon mungkin sudah menerima email pembatalan. Bila tetap dicentang, pemohon akan menerima email lagi.",
  );
  await dialog.getByLabel("Beri tahu pemohon lewat email bahwa permintaannya dibatalkan.").uncheck();
  await expect(dialog.locator("[data-second-email]")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(dialog).toBeHidden();
  await expect(row(a, req.key)).toBeVisible();
});

test("snooze 'Besok' moves it to Ditunda; Buka lagi brings a declined request back", async ({ a, project }) => {
  const first = await record(a.request, project, "Tunda saya");
  const second = await record(a.request, project, "Tolak lalu buka");
  await declineViaApi(a.request, second.id);

  await a.goto(`/p/${project.key}/intake`);
  await live(a);
  await expect(tab(a, /^Menunggu \(1\)$/)).toBeVisible();
  await expect(tab(a, /^Ditunda \(0\)$/)).toBeVisible();
  await expect(a.getByRole("search", { name: "Filter permintaan" }).getByTestId("filter-count")).toHaveText("Menampilkan 1 dari 1 permintaan");
  await row(a, first.key).getByRole("link").click();
  await bar(a, first.key).getByRole("button", { name: `Lainnya: tandai duplikat atau tunda ${first.key}` }).click();
  await a.getByRole("menuitem", { name: "Tunda" }).click();
  const besok = wibDate(1);
  await a.getByRole("menuitem", { name: new RegExp(`^Besok\\s*${weekdayDayMonth(besok)}$`) }).click();

  await expect(row(a, first.key)).toHaveCount(0);
  await expect(a.getByText("Semua permintaan sudah disaring.")).toBeVisible();
  await expect(tab(a, /^Ditunda \(1\)$/)).toBeVisible();
  await tab(a, /^Ditunda/).click();
  await expect(row(a, first.key)).toContainText(`Ditunda sampai ${weekdayDayMonth(besok)}`);

  // Ditolak → Buka lagi: back in Menunggu (the echo), gone from Ditolak.
  await tab(a, /^Ditolak$/).click();
  await row(a, second.key).getByRole("button", { name: `Buka lagi ${second.key}` }).click();
  await expect(row(a, second.key)).toHaveCount(0);
  await expect(a.locator("[data-snackbar]")).toContainText(`${second.key} dibuka lagi.`);
  await expect(a.getByText("Belum ada yang ditolak.")).toBeVisible();
  // An empty tab has nothing to filter.
  await expect(a.getByRole("search", { name: "Filter permintaan" })).toHaveCount(0);
  await tab(a, /^Menunggu \(1\)$/).click();
  await expect(row(a, second.key)).toBeVisible();
});

test("1440px split view is non-modal; 1024px opens a sheet with the sticky bar", async ({ a, project }) => {
  const one = await record(a.request, project, "Permintaan satu");
  const two = await record(a.request, project, "Permintaan dua");
  for (let i = 0; i < 3; i++) await record(a.request, project, `Pengisi ${i}`);

  await a.setViewportSize({ width: 1440, height: 900 });
  await a.goto(`/p/${project.key}/intake`);
  await live(a);
  await row(a, one.key).getByRole("link").click();
  const panel = a.locator("[data-intake-panel]");
  await expect(panel.getByRole("heading", { name: one.key })).toBeVisible();
  await expect(a.getByRole("dialog")).toHaveCount(0);
  await expect(a.locator('[data-intake-bar="top"]')).toBeVisible();
  // Non-modal: the list stays usable next to the panel.
  await row(a, two.key).getByRole("link").click();
  await expect(panel.getByRole("heading", { name: two.key })).toBeVisible();
  await expect(row(a, two.key).getByRole("link")).toHaveAttribute("aria-current", "true");
  await a.getByRole("combobox", { name: "Catat permintaan" }).click();
  await expect(a.getByRole("combobox", { name: "Catat permintaan" })).toBeFocused();

  await a.setViewportSize({ width: 1024, height: 800 });
  await expect(panel).toHaveCount(0);
  const sheet = a.getByRole("dialog");
  await expect(sheet).toBeVisible();
  const sticky = sheet.locator('[data-intake-bar="bottom"]');
  await expect(sticky).toBeVisible();
  await expect(sticky.getByRole("button", { name: "Terima" })).toBeVisible();
  const box = (await sticky.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(800 - 4);
  expect(box.y + box.height).toBeLessThanOrEqual(800 + 1);
  // Esc closes the sheet; a row opens it again.
  await a.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await row(a, one.key).getByRole("link").click();
  await expect(a.getByRole("dialog").locator('[data-intake-bar="bottom"]')).toBeVisible();
});

// UI final I2: at ≥ 1280 px an empty Intake has no split, so "Semua permintaan sudah disaring." uses the full width.
test("1440px: the empty state spans the full width (no empty right column); a request brings the split back", async ({ a, project }) => {
  await a.setViewportSize({ width: 1440, height: 900 });
  await a.goto(`/p/${project.key}/intake`);
  await live(a);
  const empty = a.getByText("Semua permintaan sudah disaring.");
  await expect(empty).toBeVisible();
  const tabs = (await a.getByRole("tablist", { name: "Keadaan permintaan" }).boundingBox())!;
  expect((await empty.boundingBox())!.width).toBeGreaterThan(tabs.width - 2);

  const req = await record(a.request, project, "Muncul lalu split");
  await expect(row(a, req.key)).toBeVisible();
  await expect(a.getByText(/^Pilih permintaan untuk melihat detail/)).toBeVisible();
  expect((await a.getByRole("tabpanel").boundingBox())!.width).toBeLessThan(tabs.width / 2);

  // Ditolak loads on its own: while it does, the split stays (no jump to full width and back).
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await a.route(/\/intake\?state=declined/, async (route) => {
    await held;
    await route.continue();
  });
  await tab(a, /^Ditolak$/).click();
  await expect(a.getByText("Memuat permintaan…")).toBeAttached();
  await expect(a.getByText("Pilih permintaan untuk melihat detailnya.")).toBeVisible();
  expect((await a.getByRole("tabpanel").boundingBox())!.width).toBeLessThan(tabs.width / 2);
  release();
  // Nothing declined: the empty state takes the full width again.
  await expect(a.getByText("Belum ada yang ditolak.")).toBeVisible();
  expect((await a.getByText("Belum ada yang ditolak.").boundingBox())!.width).toBeGreaterThan(tabs.width - 2);
  await a.unrouteAll({ behavior: "ignoreErrors" });
});

// A failed snapshot on Ditolak (≥ 1280): the load-failed card at full width, no empty "Pilih permintaan…" column
// (its own list never starts without the snapshot, so it is not "loading").
test("1440px: Ditolak with a failed snapshot shows 'Intake tidak bisa dimuat.' at full width, without the split", async ({ a, project }) => {
  await a.setViewportSize({ width: 1440, height: 900 });
  await a.route(`**/api/projects/${project.id}/snapshot`, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "Kesalahan server." } }) }),
  );
  await a.goto(`/p/${project.key}/intake?tab=declined`);
  const failed = a.getByRole("alert").filter({ hasText: "Intake tidak bisa dimuat." });
  await expect(failed).toBeVisible({ timeout: 30_000 });
  await expect(a.getByText(/^Pilih permintaan untuk melihat detail/)).toHaveCount(0);
  const tabs = (await a.getByRole("tablist", { name: "Keadaan permintaan" }).boundingBox())!;
  expect((await failed.boundingBox())!.width).toBeGreaterThan(tabs.width - 2);
  // Coba lagi asks for the snapshot again: once it answers, the (empty) Ditolak list shows.
  await a.unrouteAll({ behavior: "ignoreErrors" });
  await failed.getByRole("button", { name: "Coba lagi" }).click();
  await expect(a.getByText("Belum ada yang ditolak.")).toBeVisible({ timeout: 30_000 });
});

// Spec §5.11 (Task 37): N on this page focuses the request quick add.
test("N on the intake page focuses 'Catat permintaan…'", async ({ a, project }) => {
  await a.goto(`/p/${project.key}/intake`);
  await live(a);
  const quick = a.getByRole("combobox", { name: "Catat permintaan" });
  await expect(quick).toBeEnabled();
  await a.keyboard.press("n");
  await expect(quick).toBeFocused();
  await expect(quick).toHaveValue("");
});
