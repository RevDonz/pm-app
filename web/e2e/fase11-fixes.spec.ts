import { expect, test as base, type Browser, type BrowserContext, type Page, type WebSocketRoute } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  column,
  createItem,
  createMember,
  createProject,
  live,
  ORIGIN,
  snapshot,
  statusNamed,
  sysbar,
  type StorageState,
  type TestProject,
} from "./helpers";

// Fase 1.1 final fix wave (final-ui-review.md): offline open/close of a task keeps the app,
// the phone system bar with buttons stays two compact rows, member names on phones stay readable.

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

let adminState: StorageState;

const test = base.extend<{ project: TestProject; open: (opts?: Parameters<Browser["newContext"]>[0]) => Promise<Page> }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "FX"));
    await ctx.close();
  },
  /** A signed-in admin page (desktop unless the options say otherwise); closed after the test. */
  open: async ({ browser }, provide) => {
    const contexts: BrowserContext[] = [];
    await provide(async (opts) => {
      const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: DESKTOP, ...opts });
      contexts.push(ctx);
      return ctx.newPage();
    });
    await Promise.all(contexts.map((c) => c.close()));
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

const panel = (p: Page) => p.getByRole("dialog");

test("offline: opening and closing a task stays in the app and keeps the filter", async ({ open, project }) => {
  const p = await open();
  const todo = statusNamed(await snapshot(p.request, project.id), "To Do");
  const item = await createItem(p.request, project.id, "Kartu offline", todo.id);
  await p.goto(`/p/${project.key}?view=board`);
  await live(p);
  await p.getByRole("search", { name: "Filter task" }).getByLabel("Cari task").fill("offline");
  await expect(p).toHaveURL(/[?&]q=offline/);

  await p.context().setOffline(true);
  await expect(sysbar(p)).toContainText("Anda sedang offline.");

  await cardIn(p, "To Do", /Kartu offline/).click();
  await expect(panel(p)).toBeVisible();
  await expect(p).toHaveURL(new RegExp(`item=${item.key}`));
  expect(p.url().startsWith(ORIGIN)).toBe(true); // not chrome-error://chromewebdata/

  await panel(p).getByRole("button", { name: "Tutup" }).click();
  await expect(panel(p)).toHaveCount(0);
  await expect(p).not.toHaveURL(/item=/);
  await expect(p).toHaveURL(/[?&]q=offline/);
  await expect(column(p, "To Do")).toBeVisible();
  await expect(p.getByLabel("Cari task")).toHaveValue("offline");

  // Back online: open adds a history entry, Back closes the panel without leaving the board.
  await p.context().setOffline(false);
  await live(p);
  await cardIn(p, "To Do", /Kartu offline/).click();
  await expect(panel(p)).toBeVisible();
  await p.goBack();
  await expect(panel(p)).toHaveCount(0);
  await expect(p).not.toHaveURL(/item=/);
  await expect(column(p, "To Do")).toBeVisible();
  await p.goForward();
  await expect(panel(p)).toBeVisible();
});

test("390px: the failing bar keeps its text readable and its buttons on their own row", async ({ open, project }) => {
  test.setTimeout(120_000); // "failing" needs 30 s without an open socket
  const p = await open({ viewport: PHONE, isMobile: true, hasTouch: true });
  let blocked = false;
  const sockets: WebSocketRoute[] = [];
  await p.routeWebSocket("**/ws", async (ws) => {
    if (blocked) await ws.close();
    else {
      ws.connectToServer();
      sockets.push(ws);
    }
  });
  await p.goto(`/p/${project.key}?view=list`);
  await live(p);
  blocked = true;
  for (const ws of sockets) await ws.close().catch(() => {});

  await expect(p.locator('[data-sysbar-message="failing"]')).toBeVisible({ timeout: 70_000 });
  const m = await p.evaluate(() => {
    const bar = document.querySelector("[data-sysbar]")!.getBoundingClientRect();
    const text = document.querySelector("[data-sysbar] p")!.getBoundingClientRect();
    const actions = document.querySelector("[data-sysbar-actions]")!.getBoundingClientRect();
    return { barH: bar.height, textW: text.width, textBottom: text.bottom, actionsTop: actions.top };
  });
  expect(m.barH, `bar height ${m.barH}`).toBeLessThanOrEqual(100);
  expect(m.textW, `text width ${m.textW}`).toBeGreaterThan(200);
  expect(m.actionsTop).toBeGreaterThanOrEqual(m.textBottom - 1);
  await expect(sysbar(p).getByRole("button", { name: "Coba lagi" })).toBeVisible();
  await expect(sysbar(p).getByRole("button", { name: "Muat ulang" })).toBeVisible();
});

test("Pengaturan › User: names stay readable on phones, the role select matches the button on desktop", async ({ browser, open }) => {
  const member = await createMember(browser, adminState, "Anggota");
  const row = (p: Page) => p.getByRole("listitem").filter({ has: p.getByRole("combobox", { name: `Peran ${member.name}` }) });

  const phone = await open({ viewport: PHONE, isMobile: true, hasTouch: true });
  await phone.goto("/settings?tab=user");
  const r = row(phone);
  await expect(r).toBeVisible();
  const name = r.getByText(member.name, { exact: true });
  const nameBox = (await name.boundingBox())!;
  const selectBox = (await r.getByRole("combobox").boundingBox())!;
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true); // not truncated
  expect(selectBox.y).toBeGreaterThanOrEqual(nameBox.y + nameBox.height - 1); // select wraps under the name
  expect(Math.abs(selectBox.x - nameBox.x)).toBeLessThanOrEqual(2); // aligned with it

  const desk = await open();
  await desk.goto("/settings?tab=user");
  const d = row(desk);
  const sel = (await d.getByRole("combobox").boundingBox())!;
  const btn = (await d.getByRole("button", { name: `Nonaktifkan ${member.name}` }).boundingBox())!;
  expect(Math.abs(sel.height - btn.height), `select ${sel.height} vs button ${btn.height}`).toBeLessThanOrEqual(1);
});
