import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { addDays, todayWIB } from "../src/lib/wib";
import {
  ADMIN_STATE_FILE,
  cardIn,
  column,
  createMember,
  createProject,
  lift,
  live,
  ORIGIN,
  snapshot,
  statusNamed,
  sysbar,
  WIDE,
  type ApiItem,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// Board and List filter (spec §5.7): the desktop toolbar, the phone sheet, the
// quick-add notice, drops among the visible cards and remote changes. Two
// people like realtime.spec.ts: A is the admin, B a member invited through Mailpit.

const PHONE = { width: 390, height: 844 };
/** The phone Filter button's accessible name with one active filter. */
const FILTER_ONE = /^Filter, 1 aktif$/;

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ project: TestProject; a: Page; b: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "F"));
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
  member = await createMember(browser, adminState, "Sari");
});

async function meId(p: Page): Promise<string> {
  const res = await p.request.get("/api/me");
  expect(res.status()).toBe(200);
  const me = await res.json();
  return (me.user ?? me).id;
}

async function newLabel(p: Page, project: TestProject, name: string): Promise<string> {
  const res = await p.request.post(`/api/projects/${project.id}/labels`, { headers: { Origin: ORIGIN }, data: { name, color: "#3b82f6" } });
  expect(res.status(), await res.text()).toBeLessThan(300);
  return (await res.json()).id;
}

interface Seed {
  title: string;
  type?: "task" | "bug" | "feature";
  assignees?: string[];
  labels?: string[];
  status?: string;
  cycle?: string;
  due?: string;
}

/** Creates the tasks one by one (in this order in their column). */
async function seed(p: Page, project: TestProject, items: Seed[]): Promise<ApiItem[]> {
  const snap = await snapshot(p.request, project.id);
  const out: ApiItem[] = [];
  for (const it of items) {
    const res = await p.request.post(`/api/projects/${project.id}/items`, {
      headers: { Origin: ORIGIN },
      data: {
        title: it.title,
        type: it.type,
        status_id: statusNamed(snap, it.status ?? "To Do").id,
        assignee_ids: it.assignees,
        label_ids: it.labels,
        cycle_id: it.cycle,
        due_date: it.due,
      },
    });
    expect(res.status(), await res.text()).toBe(201);
    out.push(await res.json());
  }
  return out;
}

async function patchItem(p: Page, id: string, data: Record<string, unknown>): Promise<void> {
  const res = await p.request.patch(`/api/items/${id}`, { headers: { Origin: ORIGIN }, data });
  expect(res.status(), await res.text()).toBe(200);
}

const search = (p: Page) => p.getByRole("search", { name: "Filter task" });
const count = (p: Page) => search(p).getByTestId("filter-count");

/**
 * Ticks one value in a toolbar dropdown, waits for the tick to show, then
 * closes the menu. A keystroke that beats the re-render used to drop the value
 * just ticked (Task 14 bug P1, fixed); filter-race.spec.ts covers acting
 * without this wait.
 */
async function pick(p: Page, field: string, value: string) {
  await search(p).getByRole("button", { name: field }).click();
  const item = p.getByRole("menuitemcheckbox", { name: value });
  await item.click();
  await expect(item).toHaveAttribute("aria-checked", "true");
  await p.keyboard.press("Escape");
  await expect(p.getByRole("menu")).toBeHidden();
}

test("assignee Saya, a label and text narrow the board and survive a reload", async ({ a, project }) => {
  const me = await meId(a);
  const x = await newLabel(a, project, "Pembayaran");
  await seed(a, project, [
    { title: "Alpha satu", assignees: [me], labels: [x] },
    { title: "Alpha dua", assignees: [me], labels: [x], status: "In Progress" },
    { title: "Beta tiga", assignees: [me], labels: [x] },
    { title: "Alpha empat", labels: [x] },
    { title: "Alpha lima", assignees: [me] },
  ]);
  await a.goto(`/p/${project.key}`);
  await expect(count(a)).toHaveText("Menampilkan 5 dari 5 task");

  await pick(a, "Penerima tugas", "Saya");
  await pick(a, "Label", "Pembayaran");
  await search(a).getByRole("searchbox", { name: "Cari task" }).fill("alpha");
  await expect(count(a)).toHaveText("Menampilkan 2 dari 5 task");
  await expect(cardIn(a, "To Do", "Alpha satu")).toBeVisible();
  await expect(cardIn(a, "In Progress", "Alpha dua")).toBeVisible();
  await expect(a.getByRole("link", { name: /Beta tiga|Alpha empat|Alpha lima/ })).toHaveCount(0);

  await expect.poll(() => new URL(a.url()).searchParams.get("assignee")).toBe("me");
  await expect.poll(() => new URL(a.url()).searchParams.get("label")).toBe(x);
  await expect.poll(() => new URL(a.url()).searchParams.get("q")).toBe("alpha");

  await a.reload();
  await expect(count(a)).toHaveText("Menampilkan 2 dari 5 task");
  await expect(search(a).getByRole("searchbox", { name: "Cari task" })).toHaveValue("alpha");
  await expect(search(a).getByRole("button", { name: "Penerima tugas, 1 dipilih" })).toBeVisible();

  // Papan → Daftar keeps the filter.
  await a.getByRole("navigation", { name: "Tata letak" }).getByRole("link", { name: "Daftar" }).click();
  const table = a.getByRole("table", { name: "Daftar task" });
  await expect(table.getByRole("link")).toHaveCount(2);
  await expect(count(a)).toHaveText("Menampilkan 2 dari 5 task");
  const url = new URL(a.url());
  expect(url.searchParams.get("view")).toBe("list");
  expect(url.searchParams.get("assignee")).toBe("me");
  expect(url.searchParams.get("label")).toBe(x);
  expect(url.searchParams.get("q")).toBe("alpha");

  // Typing right after switching back keeps the view (the switch writes the URL at once).
  await a.getByRole("navigation", { name: "Tata letak" }).getByRole("link", { name: "Papan" }).click();
  await search(a).getByRole("searchbox", { name: "Cari task" }).fill("alpha s");
  await expect(count(a)).toHaveText("Menampilkan 1 dari 5 task");
  await expect(cardIn(a, "To Do", "Alpha satu")).toBeVisible();
  expect(new URL(a.url()).searchParams.get("view")).toBe("board");
});

test("a change from the other browser moves a card into and out of the filter", async ({ a, b, project }) => {
  const me = await meId(a);
  const [, other] = await seed(a, project, [{ title: "Sudah milik saya", assignees: [me] }, { title: "Belum ditugaskan" }]);
  await Promise.all([a.goto(`/p/${project.key}?assignee=me`), b.goto(`/p/${project.key}`)]);
  await Promise.all([live(a), live(b)]);
  await expect(count(a)).toHaveText("Menampilkan 1 dari 2 task");
  await expect(cardIn(a, "To Do", "Belum ditugaskan")).toHaveCount(0);

  await patchItem(b, other.id, { assignee_ids: [me] });
  await expect(cardIn(a, "To Do", "Belum ditugaskan")).toBeVisible({ timeout: 2000 });
  await expect(count(a)).toHaveText("Menampilkan 2 dari 2 task");

  await patchItem(b, other.id, { assignee_ids: [] });
  await expect(cardIn(a, "To Do", "Belum ditugaskan")).toHaveCount(0, { timeout: 2000 });
  await expect(count(a)).toHaveText("Menampilkan 1 dari 2 task");
});

test("the open panel stays when its task leaves the filter", async ({ a, b, project }) => {
  const x = await newLabel(a, project, "Mendesak");
  const [task] = await seed(a, project, [{ title: "Berlabel X", labels: [x] }, { title: "Tanpa label" }]);
  await Promise.all([a.goto(`/p/${project.key}?label=${x}`), b.goto(`/p/${project.key}`)]);
  await Promise.all([live(a), live(b)]);
  await cardIn(a, "To Do", "Berlabel X").click();
  const panel = a.getByRole("dialog", { name: new RegExp(`${task.key} Berlabel X`) });
  await expect(panel).toBeVisible();

  // The panel is modal (the board is hidden from roles meanwhile): look at the DOM.
  await patchItem(b, task.id, { label_ids: [] });
  await expect(a.locator(`[data-item-id="${task.id}"]`)).toHaveCount(0, { timeout: 2000 });
  await expect(a.getByTestId("filter-count")).toHaveText("Menampilkan 0 dari 2 task");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: task.key, exact: true })).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "Judul" })).toHaveValue("Berlabel X");
  expect(new URL(a.url()).searchParams.get("item")).toBe(task.key);
});

test("a quick-add hidden by the filter says so", async ({ a, project }) => {
  await seed(a, project, [{ title: "Bug lama", type: "bug" }]);
  await a.goto(`/p/${project.key}?type=bug`);
  await live(a);
  const input = a.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Tugas biasa");
  await input.press("Enter");

  const notice = column(a, "To Do").getByTestId("hidden-created");
  const sentence = new RegExp(`^${project.key}-\\d+ dibuat, tapi tersembunyi oleh filter\\.`);
  await expect(notice).toHaveText(sentence);
  // Read out by the page's one always-mounted status line.
  await expect(a.getByRole("status").filter({ hasText: "tersembunyi oleh filter" })).toHaveText(sentence);
  await expect(cardIn(a, "To Do", "Tugas biasa")).toHaveCount(0);
  const key = (await notice.textContent())!.split(" ")[0];

  await notice.getByRole("button", { name: "Buka task", exact: true }).click();
  const panel = a.getByRole("dialog", { name: `${key} Tugas biasa` });
  await expect(panel).toBeVisible();
  expect(new URL(a.url()).searchParams.get("type")).toBe("bug");
  await panel.getByRole("button", { name: "Tutup", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(notice).toBeVisible();

  // The next quick add clears it (this one matches the filter).
  await input.fill("!bug Bug baru");
  await input.press("Enter");
  await expect(cardIn(a, "To Do", "Bug baru")).toBeVisible();
  await expect(notice).toHaveCount(0);

  // Hapus filter in the notice shows the hidden task.
  await input.fill("Tugas kedua");
  await input.press("Enter");
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Hapus filter", exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(a.getByRole("status").filter({ hasText: "tersembunyi oleh filter" })).toHaveCount(0);
  await expect(cardIn(a, "To Do", "Tugas kedua")).toBeVisible();
  await expect(cardIn(a, "To Do", "Tugas biasa")).toBeVisible();
  expect(new URL(a.url()).searchParams.get("type")).toBeNull();
});

test("dragging while filtered keeps the visible order", async ({ a, project }) => {
  // To Do: H0 V1 H1 V2 H2 V3 (in this order); the filter shows the bugs V1, V2, V3.
  await seed(a, project, [
    { title: "Tersembunyi 0" },
    { title: "Terlihat 1", type: "bug" },
    { title: "Tersembunyi 1" },
    { title: "Terlihat 2", type: "bug" },
    { title: "Tersembunyi 2" },
    { title: "Terlihat 3", type: "bug" },
  ]);
  await a.goto(`/p/${project.key}?type=bug`);
  await live(a);
  const todo = column(a, "To Do");
  const visible = () => todo.getByRole("link").allTextContents();
  await expect(todo.getByRole("link")).toHaveCount(3);

  const moved = a.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  const { drop } = await lift(a, cardIn(a, "To Do", "Terlihat 3"), cardIn(a, "To Do", "Terlihat 2"));
  await drop();
  expect((await moved).status()).toBe(200);
  await expect.poll(async () => (await visible()).map((t) => /Terlihat \d/.exec(t)?.[0])).toEqual(["Terlihat 1", "Terlihat 3", "Terlihat 2"]);

  await a.reload();
  await expect(todo.getByRole("link")).toHaveCount(3);
  expect((await visible()).map((t) => /Terlihat \d/.exec(t)?.[0])).toEqual(["Terlihat 1", "Terlihat 3", "Terlihat 2"]);
});

test("Siklus berjalan and Tenggat overdue narrow the board and survive reload", async ({ a, project }) => {
  const today = todayWIB();
  const res = await a.request.post(`/api/projects/${project.id}/cycles`, {
    headers: { Origin: ORIGIN },
    data: { name: "Sprint Uji", start_date: addDays(today, -3), end_date: addDays(today, 10) },
  });
  expect(res.status(), await res.text()).toBe(201);
  const cycle = (await res.json()).id as string;
  const yesterday = addDays(today, -1);
  const [, , , closed] = await seed(a, project, [
    { title: "Siklus terlambat", cycle, due: yesterday },
    { title: "Siklus besok", cycle, due: addDays(today, 1) },
    { title: "Luar siklus terlambat", due: yesterday },
    { title: "Siklus sudah selesai", cycle, due: yesterday },
  ]);
  const snap = await snapshot(a.request, project.id);
  const moved = await a.request.post(`/api/items/${closed.id}/move`, { headers: { Origin: ORIGIN }, data: { status_id: statusNamed(snap, "Done").id } });
  expect(moved.status(), await moved.text()).toBe(200);

  await a.goto(`/p/${project.key}`);
  await expect(count(a)).toHaveText("Menampilkan 4 dari 4 task");
  await pick(a, "Siklus", "Siklus berjalan");
  await expect(count(a)).toHaveText("Menampilkan 3 dari 4 task");

  // Tenggat sits under "+ Filter" on a wide toolbar.
  await search(a).getByRole("button", { name: "Filter lainnya" }).click();
  const more = a.getByRole("dialog", { name: "Filter lainnya" });
  await more.getByRole("group", { name: "Tenggat" }).getByRole("radio", { name: "Terlambat" }).check();
  await expect(count(a)).toHaveText("Menampilkan 1 dari 4 task");
  await a.keyboard.press("Escape");
  await expect(more).toBeHidden();
  await expect(search(a).getByRole("button", { name: "Filter lainnya, 1 aktif" })).toBeFocused();
  await expect(cardIn(a, "To Do", "Siklus terlambat")).toBeVisible();
  await expect(a.getByRole("link", { name: /Siklus besok|Luar siklus terlambat|Siklus sudah selesai/ })).toHaveCount(0);
  await expect.poll(() => new URL(a.url()).searchParams.get("cycle")).toBe("current");
  await expect.poll(() => new URL(a.url()).searchParams.get("due")).toBe("overdue");

  await a.reload();
  await expect(count(a)).toHaveText("Menampilkan 1 dari 4 task");
  await expect(search(a).getByRole("button", { name: "Siklus, 1 dipilih" })).toBeVisible();
  const chips = search(a).getByRole("list", { name: "Filter aktif" });
  await expect(chips.getByRole("listitem")).toHaveText(["Tenggat: Terlambat"]);
  await chips.getByRole("button", { name: "Hapus filter Tenggat: Terlambat" }).click();
  await expect(count(a)).toHaveText("Menampilkan 3 dari 4 task");
  await expect(chips).toHaveCount(0);
  await expect.poll(() => new URL(a.url()).searchParams.has("due")).toBe(false);
});

test("1024px: 'Filter · 2' popover and removable chips", async ({ browser, project }) => {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1024, height: 800 } });
  try {
    const p = await ctx.newPage();
    const me = await meId(p);
    await seed(p, project, [
      { title: "Bug saya", type: "bug", assignees: [me] },
      { title: "Task saya", assignees: [me] },
      { title: "Bug orang lain", type: "bug" },
    ]);
    // A label id that no longer exists (deleted since the link was shared).
    const gone = "0190a000-0000-7000-8000-0000000000ff";
    await p.goto(`/p/${project.key}?label=${gone}`);
    await expect(count(p)).toHaveText("Menampilkan 0 dari 3 task");
    const chips = search(p).getByRole("list", { name: "Filter aktif" });
    await expect(chips.getByRole("listitem")).toHaveText(["Label terhapus"]);
    await chips.getByRole("button", { name: "Hapus filter Label terhapus" }).click();
    await expect(count(p)).toHaveText("Menampilkan 3 dari 3 task");
    await expect(chips).toHaveCount(0);
    await expect.poll(() => new URL(p.url()).searchParams.has("label")).toBe(false);

    // No inline menus at this width: one button opens every field.
    await expect(search(p).getByRole("button", { name: "Penerima tugas" })).toHaveCount(0);
    await search(p).getByRole("button", { name: "Filter", exact: true }).click();
    const pop = p.getByRole("dialog", { name: "Filter" });
    await pop.getByRole("group", { name: "Penerima tugas" }).getByRole("checkbox", { name: "Saya" }).check();
    await pop.getByRole("group", { name: "Tipe" }).getByRole("checkbox", { name: "Bug" }).check();
    await expect(count(p)).toHaveText("Menampilkan 1 dari 3 task");
    await p.keyboard.press("Escape");
    await expect(pop).toBeHidden();
    const button = search(p).getByRole("button", { name: "Filter, 2 aktif" });
    await expect(button).toBeFocused();
    await expect(button).toHaveText("Filter · 2");
    await expect(chips.getByRole("listitem")).toHaveText(["Penerima: Saya", "Tipe: Bug"]);

    await chips.getByRole("button", { name: "Hapus filter Tipe: Bug" }).click();
    await expect(count(p)).toHaveText("Menampilkan 2 dari 3 task");
    await expect(chips.getByRole("listitem")).toHaveText(["Penerima: Saya"]);
    await expect(search(p).getByRole("button", { name: "Filter, 1 aktif" })).toBeVisible();
    await expect.poll(() => new URL(p.url()).searchParams.has("type")).toBe(false);
    expect(new URL(p.url()).searchParams.get("assignee")).toBe("me");
  } finally {
    await ctx.close();
  }
});

test.describe("phone", () => {
  test("phone: the filter sheet applies at once and shows the count", async ({ browser, project }) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, hasTouch: true, isMobile: true });
    try {
      const p = await ctx.newPage();
      const me = await meId(p);
      await seed(p, project, [{ title: "Punya saya", assignees: [me] }, { title: "Punya orang lain" }, { title: "Sedang jalan", status: "In Progress" }]);
      await p.goto(`/p/${project.key}`); // phones get the List
      const list = p.getByRole("list", { name: "Daftar task" });
      await expect(list.getByRole("link")).toHaveCount(3);

      await search(p).getByRole("button", { name: "Filter", exact: true }).click();
      const sheet = p.getByRole("dialog", { name: "Filter" });
      await sheet.getByRole("checkbox", { name: "Saya" }).check();
      await expect(sheet.getByRole("checkbox", { name: "Saya" })).toBeChecked();
      // Applied at once: the footer counts already, and the URL holds it.
      await expect(sheet.getByRole("button", { name: "Lihat 1 task", exact: true })).toBeVisible();
      await expect.poll(() => new URL(p.url()).searchParams.get("assignee")).toBe("me");
      await sheet.getByRole("button", { name: "Lihat 1 task", exact: true }).click();
      await expect(sheet).toBeHidden();
      await expect(search(p).getByRole("button", { name: FILTER_ONE })).toBeFocused();
      await expect(list.getByRole("link")).toHaveCount(1);
      await expect(list.getByRole("link", { name: "Punya saya" })).toBeVisible();

      // The board's column tabs count what is shown.
      // Phones: the layout switcher is one button opening the "Tata letak" menu.
      await p.getByRole("navigation", { name: "Tata letak" }).getByRole("button", { name: /^Tata letak/ }).click();
      await p.getByRole("menu", { name: "Tata letak" }).getByRole("menuitemradio", { name: "Papan" }).click();
      const tabs = p.getByRole("tablist", { name: "Kolom papan" });
      await expect(tabs.getByRole("tab", { name: /To Do/ }).getByRole("img", { name: "1 task" })).toBeVisible();
      await expect(tabs.getByRole("tab", { name: /In Progress/ }).getByRole("img", { name: "0 task" })).toBeVisible();

      // Hapus filter in the sheet clears everything at once.
      await search(p).getByRole("button", { name: FILTER_ONE }).click();
      await sheet.getByRole("button", { name: "Hapus filter", exact: true }).click();
      await expect(sheet.getByRole("checkbox", { name: "Saya" })).not.toBeChecked();
      await expect(sheet.getByRole("button", { name: "Lihat 3 task", exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Hapus filter", exact: true })).toBeDisabled();
      await sheet.getByRole("button", { name: "Lihat 3 task", exact: true }).click();
      await expect(search(p).getByRole("button", { name: "Filter", exact: true })).toBeVisible();
      await expect(tabs.getByRole("tab", { name: /To Do/ }).getByRole("img", { name: "2 task" })).toBeVisible();
    } finally {
      await ctx.close();
    }
  });

  test("390px offline: the filter sheet footer stays clickable above the system bar", async ({ browser, project }) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE, hasTouch: true, isMobile: true });
    try {
      const p = await ctx.newPage();
      await seed(p, project, [{ title: "Satu" }, { title: "Dua", type: "bug" }]);
      await p.goto(`/p/${project.key}?type=bug`);
      await live(p);
      await search(p).getByRole("button", { name: FILTER_ONE }).click();
      const sheet = p.getByRole("dialog", { name: "Filter" });
      const show = sheet.getByRole("button", { name: "Lihat 1 task", exact: true });
      await expect(show).toBeVisible();

      await ctx.setOffline(true);
      await expect(sysbar(p)).toContainText("Anda sedang offline.", { timeout: 2000 });
      const bar = (await sysbar(p).boundingBox())!;
      await expect.poll(async () => { const b = (await show.boundingBox())!; return b.y + b.height; }).toBeLessThanOrEqual(bar.y);
      const hit = await show.evaluate((node) => {
        const r = node.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return el !== null && node.contains(el);
      });
      expect(hit, "the button is on top at its centre").toBe(true);
      await show.click();
      await expect(sheet).toBeHidden();
      await ctx.setOffline(false);
      await expect(sysbar(p)).toBeHidden({ timeout: 5000 });
    } finally {
      await ctx.close();
    }
  });
});
