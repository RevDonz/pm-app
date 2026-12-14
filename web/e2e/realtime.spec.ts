import { expect, test as base, type BrowserContext, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  arrivedAt,
  blockSocket,
  cardIn,
  column,
  columnOf,
  createItem,
  createMember,
  createProject,
  ensureApiUp,
  dragCard,
  killApi,
  lift,
  live,
  movesOf,
  ORIGIN,
  moveViaApi,
  snapshot,
  statusNamed,
  sysbar,
  trackCard,
  trackMoves,
  waitForNewApi,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

const ADMIN_NAME = "Admin E2E"; // the name `admin create` gives the E2E admin

// Two people, two browsers. A is the admin (cookies from global-setup, so this
// file adds no login), B a member invited through Mailpit.
let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; b: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    const page = await ctx.newPage();
    await trackMoves(page);
    await provide(page);
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
    const page = await ctx.newPage();
    await trackMoves(page);
    await provide(page);
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Budi");
});

// A test that fails while the api is down must not hand the next test a restarting api.
test.afterEach(() => ensureApiUp());

/** Marks the document so a later reload is detectable. */
const markPage = (p: Page) => p.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));
const wasReloaded = (p: Page) => p.evaluate(() => !(window as unknown as { __noReload?: boolean }).__noReload);

async function seed(a: Page, project: TestProject, title: string, status = "To Do") {
  const snap = await snapshot(a.request, project.id);
  return createItem(a.request, project.id, title, statusNamed(snap, status).id);
}

async function openBoth(a: Page, b: Page, project: TestProject, title: string) {
  await Promise.all([a.goto(`/p/${project.key}`), b.goto(`/p/${project.key}`)]);
  await Promise.all([expect(cardIn(a, "To Do", title)).toBeVisible(), expect(cardIn(b, "To Do", title)).toBeVisible()]);
  // Both clients must be live, not just showing a first snapshot.
  await Promise.all([live(a), live(b)]);
}

test("card moved by A appears on B within 1s without reload", async ({ a, b, project }) => {
  const item = await seed(a, project, "Kartu realtime");
  await openBoth(a, b, project, "Kartu realtime");
  await markPage(b);
  await trackCard(b, item.id);

  await dragCard(a, cardIn(a, "To Do", "Kartu realtime"), column(a, "In Progress"));
  await expect.poll(async () => (await movesOf(a)).length).toBe(1);
  const [move] = await movesOf(a);
  expect(move.status).toBe(200);

  // Both times are Date.now() inside the pages: A's response arriving, B's card appearing in the column.
  const arrived = await arrivedAt(b, "In Progress", 3000);
  const delay = arrived - move.end;
  console.log(`realtime: B showed the move ${delay} ms after A's response`);
  expect(delay, `B showed the move ${delay} ms after A's response`).toBeLessThan(1000);
  await expect(cardIn(b, "To Do", "Kartu realtime")).toHaveCount(0);
  expect(await wasReloaded(b)).toBe(false);
});

test("concurrent move converges", async ({ a, b, project }) => {
  const item = await seed(a, project, "Rebutan");
  await openBoth(a, b, project, "Rebutan");
  await Promise.all([trackCard(a, item.id), trackCard(b, item.id)]);

  // Hold each move request at the network until both are pending, then let them go together.
  let pending = 0;
  let release!: () => void;
  const bothPending = new Promise<void>((r) => (release = r));
  const hold = async (route: Route) => {
    if (++pending === 2) release();
    await Promise.race([bothPending, new Promise((r) => setTimeout(r, 10_000))]);
    await route.continue();
  };
  await Promise.all([a.route("**/api/items/*/move", hold), b.route("**/api/items/*/move", hold)]);

  // Both people carry the card to different columns and drop it.
  const liftA = await lift(a, cardIn(a, "To Do", "Rebutan"), column(a, "In Progress"));
  const liftB = await lift(b, cardIn(b, "To Do", "Rebutan"), column(b, "In Review"));
  await Promise.all([liftA.drop(), liftB.drop()]);
  await expect.poll(async () => (await movesOf(a)).length + (await movesOf(b)).length, { timeout: 15_000 }).toBe(2);
  const [ma] = await movesOf(a);
  const [mb] = await movesOf(b);
  expect([ma.status, mb.status]).toEqual([200, 200]);
  expect(pending, "both moves were in flight at the same time").toBe(2);
  expect(ma.start).toBeLessThan(mb.end);
  expect(mb.start).toBeLessThan(ma.end);
  const later = Math.max(ma.end, mb.end);

  const snap = await snapshot(a.request, project.id);
  const winner = snap.statuses.find((s) => s.id === snap.items.find((i) => i.id === item.id)?.status_id)!.name;
  expect(["In Progress", "In Review"]).toContain(winner);

  const [ta, tb] = await Promise.all([arrivedAt(a, winner, 3000), arrivedAt(b, winner, 3000)]);
  const delay = Math.max(ta, tb) - later;
  console.log(`concurrent: converged on "${winner}" ${delay} ms after the later response`);
  expect(delay, `both screens converged ${delay} ms after the later response`).toBeLessThan(1000);
  expect(await Promise.all([columnOf(a, item.id), columnOf(b, item.id)])).toEqual([winner, winner]);
});

test("reconnect after api restart resumes without stale board", async ({ a, b, project }) => {
  const item = await seed(a, project, "Setelah restart");
  // B's socket may only reconnect when the test lets it: the gap in which A's move happens is then certain.
  const bSocket = await blockSocket(b);
  await openBoth(a, b, project, "Setelah restart");
  await markPage(a);
  await markPage(b);

  bSocket.block();
  const old = killApi();
  await expect(sysbar(b)).toBeVisible({ timeout: 10_000 });
  await waitForNewApi(old);

  // The new api is up, B is still cut off: the move happens while B is disconnected.
  await moveViaApi(a.request, item.id, statusNamed(await snapshot(a.request, project.id), "In Progress").id);
  await expect(sysbar(b)).toBeVisible();
  expect(await columnOf(b, item.id)).toBe("To Do"); // B has not heard of it yet

  bSocket.allow();
  await expect(cardIn(b, "In Progress", "Setelah restart")).toBeVisible({ timeout: 20_000 });
  await expect(cardIn(b, "To Do", "Setelah restart")).toHaveCount(0);
  await expect(cardIn(a, "In Progress", "Setelah restart")).toBeVisible({ timeout: 20_000 });
  await expect(sysbar(b)).toBeHidden();
  await live(b);
  expect(await wasReloaded(a)).toBe(false);
  expect(await wasReloaded(b)).toBe(false);

  // B's board equals the server's, and B is live again: a move made by A after the resume arrives too.
  const snap = await snapshot(a.request, project.id);
  expect(snap.items.find((i) => i.id === item.id)?.status_id).toBe(statusNamed(snap, "In Progress").id);
  await dragCard(a, cardIn(a, "In Progress", "Setelah restart"), column(a, "In Review"));
  await expect(cardIn(b, "In Review", "Setelah restart")).toBeVisible({ timeout: 3000 });
});

test("toast shown on B not on A", async ({ a, b, project }) => {
  const item = await seed(a, project, "Kabar baru");
  const marker = await seed(a, project, "Penanda", "In Review");
  await openBoth(a, b, project, "Kabar baru");

  // A card B can see only flashes: no toast.
  await dragCard(a, cardIn(a, "To Do", "Kabar baru"), column(a, "In Progress"));
  await expect(cardIn(b, "In Progress", "Kabar baru")).toBeVisible();
  await expect(b.locator(`[data-item-id="${item.id}"] .remote-flash`)).toBeVisible();
  await expect(b.getByText(/mengubah|membuat \d+ perubahan/)).toHaveCount(0);

  // Dibatalkan is collapsed on B, so the card is not on screen: toast.
  await dragCard(a, cardIn(a, "In Progress", "Kabar baru"), column(a, "Dibatalkan"));
  await expect(b.getByText(`${ADMIN_NAME} mengubah ${item.key}`)).toBeVisible({ timeout: 2000 });
  // A never gets a toast for its own move. Rather than wait a while, make A prove it has
  // handled that event: events reach a board in project order, so once A shows a later
  // change from B (on a card A can see: a flash, no toast), its own move came through before
  // it, and a wrongly delivered toast (shown at once, for 4 s) would be on screen now.
  await moveViaApi(b.request, marker.id, statusNamed(await snapshot(a.request, project.id), "In Progress").id);
  await expect(cardIn(a, "In Progress", "Penanda")).toHaveCount(1);
  await expect(a.getByText(new RegExp(`${ADMIN_NAME} (mengubah|membuat \\d+ perubahan)`))).toHaveCount(0);
});

test("a new page and a new title toast on B; a deleted page stays quiet", async ({ a, b, project }) => {
  await seed(a, project, "Kartu");
  await openBoth(a, b, project, "Kartu");
  const created = await a.request.post(`/api/projects/${project.id}/pages`, { headers: { Origin: ORIGIN }, data: { title: "Notulen" } });
  expect(created.status()).toBe(201);
  const { page } = (await created.json()) as { page: { id: string } };
  const first = b.getByText(`${ADMIN_NAME} membuat halaman "Notulen".`);
  await expect(first).toBeVisible({ timeout: 2000 });
  await expect(first).toHaveCount(0, { timeout: 8000 }); // gone: the next change gets its own toast instead of merging
  expect((await a.request.patch(`/api/pages/${page.id}`, { headers: { Origin: ORIGIN }, data: { title: "Notulen rapat" } })).status()).toBe(200);
  const second = b.getByText(`${ADMIN_NAME} mengubah judul halaman menjadi "Notulen rapat".`);
  await expect(second).toBeVisible({ timeout: 2000 });
  // The delete would merge into that toast ("membuat 2 perubahan"); a page created right after it proves B handled it.
  expect((await a.request.delete(`/api/pages/${page.id}`, { headers: { Origin: ORIGIN } })).status()).toBe(204);
  await expect(second).toHaveCount(0, { timeout: 8000 });
  expect((await a.request.post(`/api/projects/${project.id}/pages`, { headers: { Origin: ORIGIN }, data: {} })).status()).toBe(201);
  await expect(b.getByText(`${ADMIN_NAME} membuat halaman "Tanpa judul".`)).toBeVisible({ timeout: 2000 });
});

test("new project appears in B sidebar without reload", async ({ a, b }) => {
  await b.goto("/");
  await expect(b.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await live(b);
  await markPage(b);

  const project = await createProject(a.request, "S");
  await expect(b.getByRole("link", { name: new RegExp(project.name) })).toBeVisible({ timeout: 2000 });
  expect(await wasReloaded(b)).toBe(false);
});
