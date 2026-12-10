import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";

export const ORIGIN = "http://localhost:8780";
export const MAILPIT = "http://localhost:8785";
export const ADMIN = { email: "admin@e2e.test", password: "rahasia123" };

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
    .poll(
      async () => {
        const list = await fetch(`${MAILPIT}/api/v1/messages?limit=200`).then((r) => r.json());
        const msg = (list.messages ?? []).find((m: { To: { Address: string }[] }) => m.To.some((t) => t.Address === email));
        if (!msg) return "";
        const full = await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`).then((r) => r.json());
        token = /\/invite\/([A-Za-z0-9_-]+)/.exec(`${full.Text}\n${full.HTML}`)?.[1] ?? "";
        return token;
      },
      { message: `invite email for ${email}`, timeout: 20_000 },
    )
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
export async function createProject(request: APIRequestContext, prefix = "R"): Promise<TestProject> {
  const key = prefix + uniq().toUpperCase().replace(/[^A-Z0-9]/g, "X");
  const name = `Papan ${key}`;
  const res = await request.post("/api/projects", { headers: { Origin: ORIGIN }, data: { name, key, emoji: "🧪", is_private: false } });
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

const PID_FILE = path.resolve(__dirname, "../../.e2e-api.pid");
const readPid = () => Number(readFileSync(PID_FILE, "utf8").trim());

/**
 * Kills the api with SIGTERM; scripts/e2e-api.sh (the supervisor `make e2e`
 * starts) brings a new one up. Resolves once the new api answers through Caddy.
 */
export async function restartApi(): Promise<void> {
  const old = readPid();
  process.kill(old, "SIGTERM");
  await expect
    .poll(
      async () => {
        try {
          if (readPid() === old) return false;
          const res = await fetch(`${ORIGIN}/api/healthz`);
          return res.ok;
        } catch {
          return false;
        }
      },
      { message: "api restarted and healthy", timeout: 30_000, intervals: [200, 300, 500] },
    )
    .toBe(true);
}
