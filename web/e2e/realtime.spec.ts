import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import {
  ADMIN,
  cardIn,
  column,
  createItem,
  createMember,
  createProject,
  dragCard,
  lift,
  loginState,
  ORIGIN,
  restartApi,
  snapshot,
  statusNamed,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// Two people, two browsers. A is the admin, B a member invited through Mailpit.
// Each user logs in once per file (the server rate-limits logins).
const ADMIN_NAME = "Admin E2E"; // the name `admin create` gives the E2E admin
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
  adminState = await loginState(browser, ADMIN);
  member = await createMember(browser, adminState, "Budi");
});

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
  await Promise.all([expect(a.getByText("Menyambung ulang…")).toHaveCount(0), expect(b.getByText("Menyambung ulang…")).toHaveCount(0)]);
}

test("card moved by A appears on B within 1s without reload", async ({ a, b, project }) => {
  await seed(a, project, "Kartu realtime");
  await openBoth(a, b, project, "Kartu realtime");
  await markPage(b);

  const moved = a.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  await dragCard(a, cardIn(a, "To Do", "Kartu realtime"), column(a, "In Progress"));
  expect((await moved).status()).toBe(200);
  const t0 = Date.now();

  await expect(cardIn(b, "In Progress", "Kartu realtime")).toBeVisible({ timeout: 1000 });
  const elapsed = Date.now() - t0;
  expect(elapsed, `B saw the move ${elapsed} ms after A's response`).toBeLessThan(1000);
  await expect(cardIn(b, "To Do", "Kartu realtime")).toHaveCount(0);
  expect(await wasReloaded(b)).toBe(false);
});

test("concurrent move converges", async ({ a, b, project }) => {
  const item = await seed(a, project, "Rebutan");
  await openBoth(a, b, project, "Rebutan");

  // Both people pick the card up and carry it to different columns, then let go
  // at the same moment, so the two POSTs reach the server together.
  const liftA = await lift(a, cardIn(a, "To Do", "Rebutan"), column(a, "In Progress"));
  const liftB = await lift(b, cardIn(b, "To Do", "Rebutan"), column(b, "In Review"));
  const sent = [a, b].map((p) => p.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST"));
  await Promise.all([liftA.drop(), liftB.drop()]);
  const responses = await Promise.all(sent);
  for (const r of responses) expect(r.status()).toBe(200);

  const where = (p: Page) =>
    p.evaluate((id) => {
      const el = document.querySelector(`[data-item-id="${id}"]`);
      return { count: document.querySelectorAll(`[data-item-id="${id}"]`).length, column: el?.closest("section")?.querySelector("h3")?.textContent ?? "" };
    }, item.id);
  const serverColumn = async () => {
    const snap = await snapshot(a.request, project.id);
    const st = snap.statuses.find((s) => s.id === snap.items.find((i) => i.id === item.id)?.status_id);
    return st?.name ?? "";
  };

  await expect
    .poll(
      async () => {
        const [pa, pb, srv] = await Promise.all([where(a), where(b), serverColumn()]);
        const ok = pa.count === 1 && pb.count === 1 && pa.column.includes(srv) && pb.column.includes(srv);
        return ok ? srv : `a=${pa.column}(${pa.count}) b=${pb.column}(${pb.count}) server=${srv}`;
      },
      { message: "both screens show the server's column", timeout: 2000, intervals: [100, 150, 250] },
    )
    .toMatch(/^(In Progress|In Review)$/);
});

test("reconnect after api restart resumes without stale board", async ({ a, b, project }) => {
  await seed(a, project, "Setelah restart");
  await openBoth(a, b, project, "Setelah restart");
  await markPage(a);
  await markPage(b);

  await restartApi();

  // Both sockets come back by themselves and the board is live again.
  await expect(a.getByText("Menyambung ulang…")).toBeHidden({ timeout: 30_000 });
  await expect(b.getByText("Menyambung ulang…")).toBeHidden({ timeout: 30_000 });
  await expect(a.locator("[aria-busy=true]")).toHaveCount(0, { timeout: 30_000 });
  await expect(b.locator("[aria-busy=true]")).toHaveCount(0, { timeout: 30_000 });

  await dragCard(a, cardIn(a, "To Do", "Setelah restart"), column(a, "In Progress"));
  await expect(cardIn(a, "In Progress", "Setelah restart")).toBeVisible();
  await expect(cardIn(b, "In Progress", "Setelah restart")).toBeVisible({ timeout: 2000 });
  await expect(cardIn(b, "To Do", "Setelah restart")).toHaveCount(0);
  expect(await wasReloaded(a)).toBe(false);
  expect(await wasReloaded(b)).toBe(false);

  // B's board equals the server's.
  const snap = await snapshot(a.request, project.id);
  const server = snap.items.find((i) => i.title === "Setelah restart");
  expect(server?.status_id).toBe(statusNamed(snap, "In Progress").id);
});

test("toast shown on B not on A", async ({ a, b, project }) => {
  const item = await seed(a, project, "Kabar baru");
  await openBoth(a, b, project, "Kabar baru");

  // A card B can see only flashes: no toast.
  await dragCard(a, cardIn(a, "To Do", "Kabar baru"), column(a, "In Progress"));
  await expect(cardIn(b, "In Progress", "Kabar baru")).toBeVisible();
  await expect(b.locator(`[data-item-id="${item.id}"] .remote-flash`)).toBeVisible();
  await expect(b.getByText(/mengubah|membuat \d+ perubahan/)).toHaveCount(0);

  // Dibatalkan is collapsed on B, so the card is not on screen: toast.
  await dragCard(a, cardIn(a, "In Progress", "Kabar baru"), column(a, "Dibatalkan"));
  await expect(b.getByText(`${ADMIN_NAME} mengubah ${item.key}`)).toBeVisible({ timeout: 2000 });
  // A never gets a toast for its own move. This is the one negative that needs a
  // wait: give a wrongly delivered toast time to show (B's arrived within ~100 ms).
  await a.waitForTimeout(500);
  await expect(a.getByText(/mengubah|membuat \d+ perubahan/)).toHaveCount(0);
});

test("new project appears in B sidebar without reload", async ({ a, b }) => {
  await b.goto("/");
  await expect(b.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await expect(b.getByText("Menyambung ulang…")).toHaveCount(0);
  await markPage(b);

  const project = await createProject(a.request, "S");
  await expect(b.getByRole("link", { name: new RegExp(project.name) })).toBeVisible({ timeout: 2000 });
  expect(await wasReloaded(b)).toBe(false);
});
