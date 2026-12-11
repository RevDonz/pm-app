import { expect, test as base, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { SYS_TEXT } from "../src/lib/sysbar";
import {
  ADMIN_STATE_FILE,
  blockSocket,
  column,
  createItem,
  createProject,
  ensureApiUp,
  expectNoPageOverflow,
  killApi,
  live,
  ORIGIN,
  snapshot,
  statusNamed,
  sysbar,
  waitForNewApi,
  type StorageState,
  type TestProject,
} from "./helpers";

// The system bar (spec §5.1, §8 "E2E bilah sistem"). Timers follow ruling R3:
// "visible within 2 s" counts from the moment data-socket leaves "open" (the
// api's shutdown and the auth probe come before that), "gone within 2 s" from
// the moment the api answers again.

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const REVEAL_MS = 2000;
const REMOVE_MS = 2000;

let adminState: StorageState;

const test = base.extend<{ project: TestProject; open: (opts?: Parameters<Browser["newContext"]>[0]) => Promise<Page> }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "SB"));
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

// A test that fails while the api is down must not hand the next test a restarting api.
test.afterEach(() => ensureApiUp());

async function seed(p: Page, project: TestProject, count: number, prefix = "Kartu") {
  const todo = statusNamed(await snapshot(p.request, project.id), "To Do");
  for (let i = 1; i <= count; i++) await createItem(p.request, project.id, `${prefix} ${String(i).padStart(2, "0")}`, todo.id);
}

declare global {
  interface Window {
    __sys?: { t: number; socket: string | null; bar: string }[];
  }
}

/** Before page.goto: an in-page log (Date.now()) of every change of data-socket and of the bar's text. */
async function recordSys(p: Page): Promise<void> {
  await p.addInitScript(() => {
    const log: { t: number; socket: string | null; bar: string }[] = [];
    window.__sys = log;
    const check = () => {
      const socket = document.querySelector("[data-socket]")?.getAttribute("data-socket") ?? null;
      const bar = document.querySelector("[data-sysbar]")?.textContent ?? "";
      const last = log.at(-1);
      if (!last || last.socket !== socket || last.bar !== bar) log.push({ t: Date.now(), socket, bar });
    };
    new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-socket"] });
  });
}

const sysLog = (p: Page) => p.evaluate(() => window.__sys ?? []);

/** Waits for data-socket to leave "open"; returns when it did (in-page time). */
async function leftOpen(p: Page): Promise<number> {
  await expect(p.locator("[data-socket]")).not.toHaveAttribute("data-socket", "open", { timeout: 15_000 });
  const log = await sysLog(p);
  const i = log.findLastIndex((e) => e.socket === "open");
  expect(i, "the socket was open before").toBeGreaterThanOrEqual(0);
  const left = log.slice(i + 1).find((e) => e.socket !== "open");
  expect(left, "a record of the socket leaving open").toBeDefined();
  return left!.t;
}

/** The api goes down for this page: new upgrades are refused, then the api is killed. Waits until the page notices. */
async function apiDown(p: Page, sock: { block(): void }): Promise<{ old: number; leftAt: number }> {
  sock.block();
  const old = killApi();
  return { old, leftAt: await leftOpen(p) };
}

/** The bar shows the reconnecting notice within REVEAL_MS of the socket leaving open. */
async function expectBarSoon(p: Page, leftAt: number): Promise<void> {
  await expect(sysbar(p)).toContainText(SYS_TEXT.reconnecting, { timeout: REVEAL_MS });
  const shownAt = (await sysLog(p)).find((e) => e.t >= leftAt && e.bar.includes(SYS_TEXT.reconnecting))!.t;
  console.log(`sysbar: shown ${shownAt - leftAt} ms after data-socket left "open"`);
  expect(shownAt - leftAt).toBeLessThan(REVEAL_MS);
}

/** The api answers again, the page may reach it: the bar goes within REMOVE_MS and the socket is open. */
async function apiBack(p: Page, sock: { allow(): void }, old: number): Promise<void> {
  await waitForNewApi(old);
  const healthyAt = Date.now();
  sock.allow();
  await expect(sysbar(p)).toBeHidden({ timeout: REMOVE_MS });
  // The first empty-bar record after the last non-empty one: later records (the socket opening) come after it.
  const log = await sysLog(p);
  const gone = log.slice(log.findLastIndex((e) => e.bar !== "") + 1).find((e) => e.bar === "");
  expect(gone, "a record of the bar going away").toBeDefined();
  const goneAt = gone!.t;
  console.log(`sysbar: gone ${goneAt - healthyAt} ms after the api was healthy`);
  expect(goneAt - healthyAt).toBeLessThan(REMOVE_MS);
  await live(p);
}

/** True when the element on top at the centre of `el` is `el` itself (or inside it): nothing covers it. */
const onTop = (el: import("@playwright/test").Locator) =>
  el.evaluate((node) => {
    const r = node.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit !== null && node.contains(hit);
  });

/** Window scroll metrics, plus the outermost elements that reach below the viewport (for the failure message). */
const pageMetrics = (p: Page) =>
  p.evaluate(() => {
    const below = Array.from(document.querySelectorAll("body *"))
      // Content clipped by a scroller (a column's cards, the sidebar's projects) is not the window's business.
      .filter((el) => !el.closest("[data-card-scroller], nav") && el.getBoundingClientRect().bottom > innerHeight + 1)
      .filter((el) => !(el.parentElement && el.parentElement.getBoundingClientRect().bottom > innerHeight + 1))
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).slice(0, 80)} bottom=${Math.round(el.getBoundingClientRect().bottom)}`);
    return { scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight, scrollY: window.scrollY, below };
  });

test("api down: the bar appears within 2 s without moving the board, and leaves within 2 s after the api is back", async ({ open, project }) => {
  const p = await open();
  await seed(p, project, 30); // more than a 900 px tall column holds: To Do scrolls inside
  const sock = await blockSocket(p);
  await recordSys(p);
  await p.goto(`/p/${project.key}`);
  const todo = column(p, "To Do");
  // An open column renders its first 15 cards (T34); the rest come as it is scrolled.
  await expect(todo.getByRole("link", { name: "Kartu 15" })).toBeAttached();
  await live(p);

  // The desktop board is exactly one viewport tall (6815512): no window scrollbar, the To Do column scrolls inside.
  const scroller = todo.locator("[data-card-scroller]");
  const heading = p.getByRole("heading", { level: 1 });
  const before = { heading: await heading.boundingBox(), backlog: await column(p, "Backlog").boundingBox(), todo: await todo.boundingBox() };
  let m = await pageMetrics(p);
  expect(m.scrollHeight, `no window scrollbar before; below the fold: ${m.below.join(" | ")}`).toBeLessThanOrEqual(m.innerHeight);
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight), "To Do overflows its column").toBe(true);

  const { old, leftAt } = await apiDown(p, sock);
  await expectBarSoon(p, leftAt);
  // The copy itself, spelled out once (spec §5.1), not only through SYS_TEXT.
  await expect(sysbar(p)).toContainText("Menyambung ulang… Halaman akan diperbarui otomatis.");

  // The 24 px strip sits in main's top padding: right of the sidebar, above the page heading, nothing moved.
  const bar = (await sysbar(p).boundingBox())!;
  expect(bar.y).toBe(0);
  expect(bar.height).toBe(24);
  expect(bar.x).toBe(256);
  expect(bar.x + bar.width).toBe(DESKTOP.width);
  expect(bar.y + bar.height).toBeLessThanOrEqual(before.heading!.y);
  expect({ heading: await heading.boundingBox(), backlog: await column(p, "Backlog").boundingBox(), todo: await todo.boundingBox() }).toEqual(before);
  m = await pageMetrics(p);
  expect(m.scrollHeight, `no window scrollbar with the bar shown; below the fold: ${m.below.join(" | ")}`).toBeLessThanOrEqual(m.innerHeight);
  await expectNoPageOverflow(p);

  // Each column still scrolls its own cards; the window does not move.
  const sb = (await scroller.boundingBox())!;
  await p.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await p.mouse.wheel(0, 5000);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  // Near its end the column shows its next cards by itself, offline too; scrolling on reaches the last one.
  await expect(async () => {
    await p.mouse.wheel(0, 5000);
    await expect(todo.getByRole("link", { name: "Kartu 30" })).toBeInViewport({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  expect((await pageMetrics(p)).scrollY).toBe(0);
  expect(await todo.boundingBox()).toEqual(before.todo);

  await apiBack(p, sock, old);
  expect(await todo.boundingBox()).toEqual(before.todo);
});

test("the bar never covers the panel close button", async ({ open, project }) => {
  const p = await open();
  await seed(p, project, 1);
  const sock = await blockSocket(p);
  await recordSys(p);
  await p.goto(`/p/${project.key}?item=${project.key}-1`);
  const panel = p.getByRole("dialog");
  const close = panel.getByRole("button", { name: "Tutup", exact: true });
  await expect(close).toBeVisible();
  await live(p);

  const { old, leftAt } = await apiDown(p, sock);
  await expectBarSoon(p, leftAt);

  // The side sheet starts below the strip (--sysbar-h): its close button is fully clear of the bar.
  const bar = (await sysbar(p).boundingBox())!;
  const btn = (await close.boundingBox())!;
  expect(btn.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(await onTop(close)).toBe(true);

  await apiBack(p, sock, old);
  await close.click();
  await expect(panel).toBeHidden();
});

test("390px: the bar sits at the bottom after scrolling and with the panel open", async ({ open, project }) => {
  const p = await open({ viewport: PHONE, hasTouch: true, isMobile: true });
  await seed(p, project, 20);
  const sock = await blockSocket(p);
  await recordSys(p);
  await p.goto(`/p/${project.key}`); // phones get the List
  const list = p.getByRole("list", { name: "Daftar task" });
  await expect(list.getByRole("link")).toHaveCount(20);
  await live(p);

  await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(async () => (await pageMetrics(p)).scrollY).toBeGreaterThan(0);

  const { old, leftAt } = await apiDown(p, sock);
  await expectBarSoon(p, leftAt);

  const atBottom = async () => {
    const bar = (await sysbar(p).boundingBox())!;
    expect(Math.abs(bar.y + bar.height - PHONE.height), `bar bottom ${bar.y + bar.height}`).toBeLessThanOrEqual(1);
    expect(bar.height).toBeGreaterThanOrEqual(44);
    return bar;
  };
  const bar = await atBottom();

  // The page can scroll its last task clear of the bar (main's bottom padding grows by --sysbar-h).
  await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const last = list.getByRole("link").last();
  await expect.poll(async () => { const b = (await last.boundingBox())!; return b.y + b.height; }).toBeLessThanOrEqual(bar.y);

  // Open a task from there: the panel is full screen, the bar stays at the bottom, the close button is clickable.
  await last.click();
  const panel = p.getByRole("dialog");
  const close = panel.getByRole("button", { name: "Tutup", exact: true });
  await expect(close).toBeVisible();
  await atBottom();
  expect(await onTop(close)).toBe(true);
  await close.click();
  await expect(panel).toBeHidden();

  await apiBack(p, sock, old);
});

test("no bar during 20 navigations and reloads", async ({ open, project }) => {
  const p = await open();
  await seed(p, project, 3);
  await p.addInitScript(() => {
    const look = () => {
      const bar = document.querySelector("[data-sysbar]");
      if (bar) sessionStorage.setItem("sysbar-watched", "1"); // the observer did see the bar element
      if (bar?.textContent) sessionStorage.setItem("sysbar-seen", "1");
    };
    new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
  });

  for (let i = 0; i < 20; i++) {
    const step = i % 3;
    if (step === 0) await p.goto("/");
    else if (step === 1) await p.goto(`/p/${project.key}`);
    else await p.reload();
    await live(p);
  }
  expect(await p.evaluate(() => sessionStorage.getItem("sysbar-watched"))).toBe("1");
  expect(await p.evaluate(() => sessionStorage.getItem("sysbar-seen"))).toBeNull();
});

test("offline: the offline message shows at once", async ({ open, project }) => {
  const p = await open();
  await seed(p, project, 1);
  await p.goto(`/p/${project.key}`);
  await live(p);

  await p.context().setOffline(true);
  await expect(sysbar(p)).toContainText("Anda sedang offline.", { timeout: 1000 });
  await expect(sysbar(p)).toContainText(SYS_TEXT.offline);

  await p.context().setOffline(false);
  await expect(sysbar(p)).toBeHidden({ timeout: 2000 });
  await live(p);
});
