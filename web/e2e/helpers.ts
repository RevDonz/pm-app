import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";

export const ORIGIN = "http://localhost:8780";
export const MAILPIT = "http://localhost:8785";
export const ADMIN = { email: "admin@e2e.test", password: "rahasia123" };
/** Written by global-setup.ts: the admin's cookies from the run's single login. */
export const ADMIN_STATE_FILE = path.resolve(__dirname, ".auth/admin.json");

export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** Log in through the UI once (the server rate-limits logins), returning the cookies to reuse. */
export async function loginState(browser: Browser, creds: { email: string; password: string }): Promise<StorageState> {
  // A fixed desktop viewport: a spec file may run with phone options, but the nav heading is a drawer there.
  const ctx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 1280, height: 720 }, hasTouch: false, isMobile: false });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.getByLabel("Email").fill(creds.email);
  await page.getByLabel("Password").fill(creds.password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await expect(page.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  const state = await ctx.storageState();
  await ctx.close();
  return state;
}

const uniq = () => Math.random().toString(36).slice(2, 8);

export interface MailSummary {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}

/**
 * The messages Mailpit holds for exactly this recipient, newest first. Mailpit is
 * shared (the dev stack sends there too), so the search runs on the server by
 * recipient instead of scanning the latest N messages.
 */
export async function mailsTo(address: string): Promise<MailSummary[]> {
  const r = await fetch(`${MAILPIT}/api/v1/search?limit=200&query=${encodeURIComponent(`to:"${address}"`)}`);
  if (!r.ok) return [];
  const body = (await r.json()) as { messages?: MailSummary[] };
  return (body.messages ?? []).filter((m) => m.To.some((t) => t.Address === address));
}

/** The first match of `pattern` in the text and HTML of the newest mail to `address` whose subject passes `subject`. */
export async function linkIn(address: string, pattern: RegExp, subject: (s: string) => boolean = () => true): Promise<string> {
  const msg = (await mailsTo(address)).find((m) => subject(m.Subject));
  if (!msg) return "";
  const full = await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`).then((r) => r.json());
  return pattern.exec(`${full.Text}\n${full.HTML}`)?.[1] ?? "";
}

/** The token in an invite link (/invite/<token>). */
export const INVITE_LINK = /\/invite\/([A-Za-z0-9_-]+)/;
/** The token in a requester link (/r/<token>). */
export const REQUESTER_LINK = /\/r\/([A-Za-z0-9_-]+)/;

export interface E2EUser {
  email: string;
  name: string;
  password: string;
  state: StorageState;
}

/**
 * A second (member) user for multi-user specs. The admin invites a unique
 * address, the invite email is read from Mailpit (filtered by recipient), the
 * invite is accepted over the API (which logs the new user in) and the session
 * is returned as a storageState. Needs an admin session (`adminState`).
 */
export async function createMember(browser: Browser, adminState: StorageState, label = "Anggota"): Promise<E2EUser> {
  const email = `${label.toLowerCase()}-${uniq()}@e2e.test`;
  const name = `${label} ${uniq()}`;
  const password = "rahasia123";

  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  try {
    const res = await admin.request.post("/api/invites", { headers: { Origin: ORIGIN }, data: { email, role: "member" } });
    expect(res.status(), await res.text()).toBeLessThan(300);
  } finally {
    await admin.close();
  }

  let token = "";
  await expect
    .poll(async () => (token = await linkIn(email, INVITE_LINK)), { message: `invite email for ${email}`, timeout: 20_000 })
    .not.toBe("");

  const ctx = await browser.newContext({ baseURL: ORIGIN });
  try {
    const res = await ctx.request.post(`/api/invites/${token}/accept`, { headers: { Origin: ORIGIN }, data: { name, password } });
    expect(res.status(), await res.text()).toBeLessThan(300);
    return { email, name, password, state: await ctx.storageState() };
  } finally {
    await ctx.close();
  }
}

export interface Status {
  id: string;
  name: string;
  category: string;
}
export interface ApiItem {
  id: string;
  key: string;
  status_id: string;
  sort_key: string;
  title: string;
}
export interface Snapshot {
  statuses: Status[];
  items: ApiItem[];
}

export interface TestProject {
  id: string;
  key: string;
  name: string;
}

/** A fresh project per test, so specs never depend on each other. Admin only. */
export async function createProject(request: APIRequestContext, prefix = "R", { isPrivate = false } = {}): Promise<TestProject> {
  const key = prefix + uniq().toUpperCase().replace(/[^A-Z0-9]/g, "X");
  const name = `Papan ${key}`;
  const res = await request.post("/api/projects", { headers: { Origin: ORIGIN }, data: { name, key, emoji: "🧪", is_private: isPrivate } });
  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  return { id: body.id ?? body.project?.id, key, name };
}

export async function snapshot(request: APIRequestContext, projectId: string): Promise<Snapshot> {
  const res = await request.get(`/api/projects/${projectId}/snapshot`);
  expect(res.status()).toBe(200);
  return res.json();
}

export const statusNamed = (snap: Snapshot, name: string): Status => {
  const s = snap.statuses.find((x) => x.name === name);
  if (!s) throw new Error(`no status ${name}`);
  return s;
};

export async function createItem(request: APIRequestContext, projectId: string, title: string, statusId?: string): Promise<ApiItem> {
  const res = await request.post(`/api/projects/${projectId}/items`, { headers: { Origin: ORIGIN }, data: { title, status_id: statusId } });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

export async function moveViaApi(request: APIRequestContext, itemId: string, statusId: string): Promise<void> {
  const res = await request.post(`/api/items/${itemId}/move`, { headers: { Origin: ORIGIN }, data: { status_id: statusId } });
  expect(res.status(), await res.text()).toBe(200);
}

/** The board column (a region named after its status) on a desktop-width page. */
/** Unfolds a section of the task panel (Aktivitas starts folded). */
export async function openSection(panel: Locator, title: string): Promise<void> {
  const head = panel.locator(`[data-panel-section="${title}"] h3 button`);
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
}

/** All seven columns side by side (the board scrolls sideways below this width). */
export const WIDE = { width: 2600, height: 900 };

export const column = (page: Page, name: string): Locator => page.getByRole("region", { name: new RegExp(`^\\S*\\s*${name}\\b`) });

/** The card for an item inside a column (a link, so keyboard and screen reader users reach it too). */
export const cardIn = (page: Page, name: string, title: string | RegExp): Locator =>
  column(page, name).getByRole("link", { name: title });

/**
 * Picks a card up with the mouse the way a person does: press, wiggle past the
 * activation distance, glide over the target. Returns a `drop()` so two users
 * can release at the same moment.
 */
export async function lift(page: Page, card: Locator, target: Locator): Promise<{ drop: () => Promise<void> }> {
  const from = await card.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("drag source or target is not visible");
  const sx = from.x + from.width / 2;
  const sy = from.y + from.height / 2;
  const tx = to.x + to.width / 2;
  const ty = to.y + Math.min(to.height / 2, 60);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 12, sy + 12, { steps: 3 });
  await page.mouse.move(tx, ty, { steps: 10 });
  await page.mouse.move(tx + 1, ty + 1);
  return { drop: () => page.mouse.up() };
}

export async function dragCard(page: Page, card: Locator, target: Locator): Promise<void> {
  const { drop } = await lift(page, card, target);
  await drop();
}

/** Which column a card is in right now, by the column's data-testid ("" when it is on no board). */
export async function columnOf(page: Page, itemId: string): Promise<string> {
  const col = page.locator('[data-testid^="column:"]').filter({ has: page.locator(`[data-item-id="${itemId}"]`) });
  if ((await col.count()) !== 1) return "";
  return ((await col.getAttribute("data-testid")) ?? "").slice("column:".length);
}

declare global {
  interface Window {
    __moves?: { start: number; end: number; status: number }[];
    __hist?: { t: number; col: string }[];
  }
}

/**
 * Before page.goto: records, in the page, when each move request started and
 * when its response arrived (Date.now(), so it is comparable across pages).
 */
export async function trackMoves(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__moves = [];
    const orig = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      const isMove = /\/api\/items\/[^/]+\/move$/.test(url) && (init?.method ?? "GET") === "POST";
      const start = Date.now();
      const res = await orig(input, init);
      if (isMove) window.__moves!.push({ start, end: Date.now(), status: res.status });
      return res;
    };
  });
}

export const movesOf = (page: Page) => page.evaluate(() => window.__moves ?? []);

/** In-page history of the column an item is shown in (a MutationObserver stamps each change). */
export async function trackCard(page: Page, itemId: string): Promise<void> {
  await page.evaluate((id) => {
    window.__hist = [];
    const read = () => document.querySelector(`[data-item-id="${id}"]`)?.closest('[data-testid^="column:"]')?.getAttribute("data-testid")?.slice(7) ?? "";
    let last: string | null = null;
    const check = () => {
      const col = read();
      if (col !== last) {
        last = col;
        window.__hist!.push({ t: Date.now(), col });
      }
    };
    check();
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true });
  }, itemId);
}

export const historyOf = (page: Page) => page.evaluate(() => window.__hist ?? []);

/** When the card last arrived in `col` (in-page time), waiting for it to be there and stay. */
export async function arrivedAt(page: Page, col: string, timeout = 5000): Promise<number> {
  await expect.poll(async () => (await historyOf(page)).at(-1)?.col, { timeout }).toBe(col);
  return (await historyOf(page)).at(-1)!.t;
}

/** The page must never scroll sideways: only the board row may. */
export async function expectNoPageOverflow(page: Page): Promise<void> {
  const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(m.scroll, `document scrollWidth ${m.scroll} vs viewport ${m.inner}`).toBeLessThanOrEqual(m.inner);
}

/** Park the pointer at the board's right edge until `target` is on screen (dnd-kit autoscroll), then drop on it. */
export async function dragWithAutoscroll(page: Page, card: Locator, target: Locator): Promise<void> {
  const from = await card.boundingBox();
  if (!from) throw new Error("card is not visible");
  const vw = page.viewportSize()!.width;
  const sx = from.x + from.width / 2;
  const sy = from.y + from.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 12, sy + 12, { steps: 3 });
  await page.mouse.move(vw - 12, sy, { steps: 12 });
  await expect
    .poll(
      async () => {
        await page.mouse.move(vw - 12, sy + 1);
        await page.mouse.move(vw - 12, sy);
        const box = await target.boundingBox();
        return !!box && box.x >= 0 && box.x + box.width <= vw;
      },
      { message: "the board autoscrolls until the target column is on screen", timeout: 15_000, intervals: [100] },
    )
    .toBe(true);
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 40), { steps: 6 });
  await page.mouse.move(box.x + box.width / 2 + 1, box.y + Math.min(box.height / 2, 40) + 1);
  await page.mouse.up();
}

/**
 * The signed-in app is live: its one socket is open (`data-socket` on the
 * AppShell root, spec §5.1). Wait for this before acting on realtime updates.
 */
export async function live(page: Page, { timeout }: { timeout?: number } = {}): Promise<void> {
  await expect(page.locator("[data-socket]")).toHaveAttribute("data-socket", "open", { timeout });
}

/** The system bar (components/shell/SystemBar.tsx): empty and hidden while there is nothing to say. */
export const sysbar = (page: Page): Locator => page.locator("[data-sysbar]");

/**
 * Before page.goto: routes the page's `/ws` upgrades through the test. While
 * blocked, a new upgrade is refused (closed before it ever opens, as a proxy
 * with no api behind it would); a socket that is already open is untouched.
 * Used with killApi() so the browser cannot reach the restarted api until
 * allow(), whatever the supervisor does.
 */
export async function blockSocket(page: Page): Promise<{ block(): void; allow(): void }> {
  let blocked = false;
  await page.routeWebSocket("**/ws", async (ws) => {
    // close() before the handler returns: Playwright would open the mocked socket otherwise.
    if (blocked) await ws.close();
    else ws.connectToServer();
  });
  return {
    block: () => {
      blocked = true;
    },
    allow: () => {
      blocked = false;
    },
  };
}

const PID_FILE = path.resolve(__dirname, "../../.e2e-api.pid");
const readPid = () => Number(readFileSync(PID_FILE, "utf8").trim());

/** The pid killApi() last stopped, until waitForNewApi() saw its successor healthy. */
let killedPid: number | null = null;

/** SIGTERM to the running api (scripts/e2e-api.sh, started by `make e2e`, brings up a new one). Returns the old pid. */
export function killApi(): number {
  const old = readPid();
  killedPid = old;
  process.kill(old, "SIGTERM");
  return old;
}

/** Resolves once a different api process answers through Caddy. */
export async function waitForNewApi(old: number): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          if (readPid() === old) return false;
          return (await fetch(`${ORIGIN}/api/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { message: "api restarted and healthy", timeout: 30_000, intervals: [200, 300, 500] },
    )
    .toBe(true);
  if (killedPid === old) killedPid = null;
}

/**
 * For afterEach in every spec that calls killApi(): a test that failed between
 * killApi() and waitForNewApi() must not leave the next test (or file) running
 * against a restarting api. Waits for the successor and for /api/healthz.
 */
export async function ensureApiUp(): Promise<void> {
  if (killedPid !== null) await waitForNewApi(killedPid);
  await expect
    .poll(
      async () => {
        try {
          return (await fetch(`${ORIGIN}/api/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { message: "api healthy after the test", timeout: 30_000, intervals: [200, 300, 500] },
    )
    .toBe(true);
}

const API_HOLD_FILE = path.resolve(__dirname, "../../.e2e-api.hold");

/** While held, the supervisor does not start a new api after killApi(): an outage that lasts until releaseApi(). */
export function holdApi(): void {
  writeFileSync(API_HOLD_FILE, "");
}

/** Lets the supervisor start the api again. Also for afterEach: harmless when nothing is held. */
export function releaseApi(): void {
  rmSync(API_HOLD_FILE, { force: true });
}

const COLLAB_PID_FILE = path.resolve(__dirname, "../../.e2e-collab.pid");
/** Collab's internal listener (loopback). Its /healthz needs no secret and is not behind Caddy. */
const COLLAB_HEALTHZ = "http://127.0.0.1:8784/healthz";
const readCollabPid = () => Number(readFileSync(COLLAB_PID_FILE, "utf8").trim());
const collabHealthy = async (): Promise<boolean> => {
  try {
    return (await fetch(COLLAB_HEALTHZ)).status === 200;
  } catch {
    return false;
  }
};

/** The pid killCollab() last stopped, until waitForNewCollab() saw its successor healthy. */
let killedCollabPid: number | null = null;

/**
 * Signals the running collab server (scripts/e2e-collab.sh, started by `make e2e`, brings up
 * a new one). SIGTERM: it stores every unsaved page first. SIGKILL: it does not. Returns the
 * old pid.
 */
export function killCollab(signal: "SIGTERM" | "SIGKILL"): number {
  const old = readCollabPid();
  killedCollabPid = old;
  process.kill(old, signal);
  return old;
}

/** Resolves once a different collab process answers its health check. */
export async function waitForNewCollab(old: number): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          return readCollabPid() !== old && (await collabHealthy());
        } catch {
          return false;
        }
      },
      { message: "collab restarted and healthy", timeout: 30_000, intervals: [200, 300, 500] },
    )
    .toBe(true);
  if (killedCollabPid === old) killedCollabPid = null;
}

/** For afterEach in every spec that calls killCollab(), as ensureApiUp() is for killApi(). */
export async function afterEachCollabUp(): Promise<void> {
  if (killedCollabPid !== null) await waitForNewCollab(killedCollabPid);
  await expect.poll(collabHealthy, { message: "collab healthy after the test", timeout: 30_000, intervals: [200, 300, 500] }).toBe(true);
}

declare global {
  interface Window {
    __cspViolation?: (line: string) => void;
  }
}

/**
 * Before page.goto: collects every Content Security Policy violation the page
 * reports, across navigations. Two sources: a `securitypolicyviolation`
 * listener in every document (init script → exposed binding) and console
 * messages mentioning "Content Security Policy" (what Chrome logs when it
 * blocks something). Returns a reader with everything seen so far.
 */
export async function collectCspViolations(page: Page): Promise<() => Promise<string[]>> {
  const seen: string[] = [];
  await page.exposeBinding("__cspViolation", ({ frame }, line: string) => {
    seen.push(`${frame.url()}: ${line}`);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      const sample = e.sample ? ` "${e.sample}"` : "";
      window.__cspViolation?.(`${e.effectiveDirective} blocked ${e.blockedURI || "inline"}${sample}`);
    });
  });
  page.on("console", (msg) => {
    if (msg.text().includes("Content Security Policy")) seen.push(`console ${msg.type()}: ${msg.text()}`);
  });
  return async () => [...seen];
}

// --- pages (Halaman)

export async function createPage(request: APIRequestContext, projectId: string, title: string, parentId?: string): Promise<string> {
  const res = await request.post(`/api/projects/${projectId}/pages`, { headers: { Origin: ORIGIN }, data: { title, parent_id: parentId } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).page.id;
}

/** The text of an open page. */
export const pageBox = (page: Page): Locator => page.getByRole("textbox", { name: "Isi halaman" });

/** The chip says "Tersimpan": the server has stored everything typed in this tab. */
export async function expectSaved(page: Page, timeout = 20_000): Promise<void> {
  await expect(page.locator('[data-editor-status="saved"]')).toBeVisible({ timeout });
}

/** Opens a page and waits until it can be written in and is stored. */
export async function openEditor(page: Page, projectKey: string, pageId: string): Promise<void> {
  await page.goto(`/p/${projectKey}/pages/${pageId}`);
  await expect(pageBox(page)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  await expectSaved(page);
}

/** The paragraphs of the editor, without the names on other people's carets. */
export const editorLines = (page: Page): Promise<string[]> =>
  pageBox(page).evaluate((root) =>
    [...root.querySelectorAll("p")].map((line) => {
      const copy = line.cloneNode(true) as HTMLElement;
      copy.querySelectorAll("[data-caret], img").forEach((e) => e.remove());
      return copy.textContent!.replaceAll("\u2060", "");
    }),
  );

type PageNode = { type: string; text?: string; content?: PageNode[] };

/** The paragraphs of the page as GET /api/pages/{id} holds them (P28). */
export async function storedLines(request: APIRequestContext, pageId: string): Promise<string[]> {
  const res = await request.get(`/api/pages/${pageId}`);
  expect(res.status(), await res.text()).toBe(200);
  const { content } = (await res.json()) as { content: PageNode | null };
  const out: string[] = [];
  const walk = (n: PageNode) => {
    if (n.type === "paragraph") out.push((n.content ?? []).map((c) => c.text ?? "").join(""));
    else n.content?.forEach(walk);
  };
  if (content) walk(content);
  return out;
}

const marker = (prefix: "a" | "b", n: number) => `${prefix}${String(n).padStart(4, "0")} `;

/** "a0001 a0002 … " */
export const markerText = (prefix: "a" | "b", count: number): string => Array.from({ length: count }, (_, i) => marker(prefix, i + 1)).join("");

/** Types numbered words at the caret, one key every `gapMs`, so a lost, doubled or moved character shows. */
export async function typeMarkers(page: Page, prefix: "a" | "b", count: number, gapMs: number): Promise<void> {
  await page.keyboard.type(markerText(prefix, count), { delay: gapMs });
}
