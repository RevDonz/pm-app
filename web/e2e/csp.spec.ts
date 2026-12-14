import { expect, test as base, type Browser, type BrowserContext, type Locator, type Page, type Response } from "@playwright/test";
import { readFileSync } from "node:fs";
import { cspHeader } from "../src/lib/csp";
import {
  ADMIN_STATE_FILE,
  collectCspViolations,
  createItem,
  createMember,
  createProject,
  INVITE_LINK,
  linkIn,
  live,
  moveViaApi,
  ORIGIN,
  REQUESTER_LINK,
  snapshot,
  statusNamed,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// The app-wide nonce CSP (spec §5.0.7, G74; plan R12/R13). `make e2e` runs `next dev`, whose policy
// also carries 'unsafe-eval'; against a production build (`next start` / standalone on :8782) set
// E2E_PROD_BUILD=1 (perf-board's E2E_PERF_PROD=1 counts too) so the exact-policy check expects none.
const DEV = !process.env.E2E_PROD_BUILD && !process.env.E2E_PERF_PROD;
const HOST = new URL(ORIGIN).host;
const H = { Origin: ORIGIN };

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "C"));
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Csp");
});

/** A page whose CSP violations are recorded from its first document on. */
async function watched(browser: Browser, state?: StorageState): Promise<{ ctx: BrowserContext; page: Page; violations: () => Promise<string[]> }> {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: state, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const violations = await collectCspViolations(page);
  return { ctx, page, violations };
}

const nonceOf = (policy: string): string => /'nonce-([^']+)'/.exec(policy)?.[1] ?? "";

/** Loads `url` as a new document, checks it was served under the app policy and waits until `ready` shows. */
async function visit(page: Page, url: string, ready: Locator): Promise<Response> {
  const res = await page.goto(url);
  expect(res, url).not.toBeNull();
  const policy = res!.headers()["content-security-policy"] ?? "";
  expect(policy, `CSP of ${url}`).toContain("script-src 'self' 'nonce-");
  await expect(ready, url).toBeVisible({ timeout: 30_000 }); // the first visit compiles the route in dev
  return res!;
}

/** The newest /r/, /invite/ or /reset-password/ token mailed to `to` (Mailpit, searched by recipient). */
async function mailedToken(to: string, pattern: RegExp, subject: (s: string) => boolean = () => true): Promise<string> {
  let token = "";
  await expect.poll(async () => (token = await linkIn(to, pattern, subject)), { message: `link for ${to}`, timeout: 30_000 }).not.toBe("");
  return token;
}

/** A task with a requester, moved to Menunggu Konfirmasi through the API: the requester is mailed a /r/ link. */
async function requesterToken(page: Page, project: TestProject): Promise<string> {
  const requester = `pemohon-csp-${Math.random().toString(36).slice(2, 8)}@e2e.test`;
  const snap = await snapshot(page.request, project.id);
  const res = await page.request.post(`/api/projects/${project.id}/items`, {
    headers: H,
    data: { title: "Cek CSP pemohon", status_id: statusNamed(snap, "In Progress").id, requester_email: requester, requester_name: "Sari Pemohon" },
  });
  expect(res.status(), await res.text()).toBe(201);
  const item = await res.json();
  await moveViaApi(page.request, item.id, statusNamed(snap, "Menunggu Konfirmasi").id);
  return mailedToken(requester, REQUESTER_LINK, (s) => s.includes("Mohon konfirmasi"));
}

test("every Fase 1–3a screen loads without a CSP violation", async ({ browser, project }) => {
  test.setTimeout(240_000);
  const admin = await watched(browser, adminState);
  const guest = await watched(browser);
  const a = admin.page;
  const g = guest.page;
  try {
    // Data for the screens: tasks, a cycle, a module, a closed task in the archive, a requester link.
    const snap = await snapshot(a.request, project.id);
    const task = await createItem(a.request, project.id, "Tugas CSP", statusNamed(snap, "To Do").id);
    await createItem(a.request, project.id, "Tugas CSP kedua", statusNamed(snap, "In Progress").id);
    const today = new Date().toISOString().slice(0, 10);
    const end = new Date(Date.now() + 13 * 86_400_000).toISOString().slice(0, 10);
    const cycle = await a.request.post(`/api/projects/${project.id}/cycles`, { headers: H, data: { name: "Sprint CSP", start_date: today, end_date: end } });
    expect(cycle.status(), await cycle.text()).toBe(201);
    const cycleId = (await cycle.json()).id;
    const mod = await a.request.post(`/api/projects/${project.id}/modules`, { headers: H, data: { name: "Modul CSP" } });
    expect(mod.status(), await mod.text()).toBe(201);
    const moduleId = (await mod.json()).id;
    const archived = await createItem(a.request, project.id, "Tugas CSP diarsipkan", statusNamed(snap, "To Do").id);
    await moveViaApi(a.request, archived.id, statusNamed(snap, "Done").id);
    const arch = await a.request.post(`/api/items/${archived.id}/archive`, { headers: H });
    expect(arch.status(), await arch.text()).toBeLessThan(300);
    const rToken = await requesterToken(a, project);

    // Signed out: login, password reset (request and link), invite, the requester page.
    await visit(g, "/login", g.getByRole("heading", { name: "Masuk" }));
    await visit(g, "/reset-password", g.getByRole("heading", { name: "Lupa password" }));
    const reset = await g.request.post("/api/auth/password-reset", { headers: H, data: { email: member.email } });
    expect(reset.status(), await reset.text()).toBe(202);
    const resetToken = await mailedToken(member.email, /\/reset-password\/([A-Za-z0-9_-]+)/, (s) => s.startsWith("Atur ulang password"));
    await visit(g, `/reset-password/${resetToken}`, g.getByRole("heading", { name: "Atur ulang password" }));
    const invitee = `undangan-csp-${Math.random().toString(36).slice(2, 8)}@e2e.test`;
    const inv = await a.request.post("/api/invites", { headers: H, data: { email: invitee, role: "member" } });
    expect(inv.status(), await inv.text()).toBeLessThan(300);
    await visit(g, `/invite/${await mailedToken(invitee, INVITE_LINK)}`, g.getByRole("heading", { name: "Selamat datang!" }));
    await visit(g, `/r/${rToken}`, g.getByRole("heading", { level: 1, name: /Cek CSP pemohon/ }));

    // Signed in: home, board, list, item panel, cycles, modules, intake, archive, project settings and import,
    // inbox, personal settings, members. `live` = the WebSocket opened (connect-src).
    await visit(a, "/", a.getByRole("heading", { name: /^Halo, / }));
    await live(a);
    await visit(a, `/p/${project.key}?view=board`, a.getByRole("link", { name: /Tugas CSP kedua/ }).first());
    await live(a);
    await visit(a, `/p/${project.key}?view=list`, a.getByRole("link", { name: /Tugas CSP kedua/ }).first());
    // Tabel: its virtualised rows are placed with inline style attributes (style-src 'unsafe-inline').
    await visit(a, `/p/${project.key}?view=spreadsheet`, a.getByRole("grid", { name: "Tabel task" }).getByRole("link", { name: task.key }));
    await visit(a, `/p/${project.key}?view=calendar`, a.getByRole("grid", { name: /^Kalender / }));
    // The phone's agenda is a screen of its own.
    await a.setViewportSize({ width: 390, height: 844 });
    await visit(a, `/p/${project.key}?view=calendar`, a.locator("[data-month-nav]"));
    await expect(a.getByRole("grid", { name: /^Kalender / })).toHaveCount(0);
    await a.setViewportSize({ width: 1440, height: 900 });
    // Gantt: inline style attributes and a decorative SVG.
    await visit(a, `/p/${project.key}?view=gantt`, a.getByRole("button", { name: /^Belum dijadwalkan/ }));
    await visit(a, `/p/${project.key}?item=${task.key}`, a.getByRole("dialog").getByRole("heading", { name: task.key, exact: true }));
    await live(a);
    await visit(a, `/p/${project.key}/cycles`, a.getByRole("link", { name: /Sprint CSP/ }).first());
    await visit(a, `/p/${project.key}/cycles/${cycleId}`, a.getByRole("heading", { level: 2, name: /Sprint CSP/ }).first());
    await visit(a, `/p/${project.key}/modules`, a.getByRole("link", { name: /Modul CSP/ }).first());
    await visit(a, `/p/${project.key}/modules/${moduleId}`, a.getByRole("heading", { level: 2, name: "Modul CSP" }));
    await visit(a, `/p/${project.key}/intake`, a.getByRole("heading", { name: "Intake" }));
    // Analitik: hand-made SVG and HTML charts with inline style attributes.
    await visit(a, `/p/${project.key}/analytics`, a.getByRole("region", { name: "Dibuat vs selesai" }));
    await visit(a, "/analytics", a.locator(`[data-project="${project.key}"]`));
    await visit(a, `/p/${project.key}/archive`, a.getByRole("heading", { name: "Arsip" }));
    await expect(a.getByText("Tugas CSP diarsipkan")).toBeVisible();
    await visit(a, `/p/${project.key}/settings`, a.getByRole("heading", { name: "Pengaturan proyek", level: 2 }));
    await visit(a, `/p/${project.key}/import`, a.getByRole("heading", { name: /^Impor task ke/ }));
    await visit(a, "/inbox", a.getByRole("heading", { name: "Inbox", exact: true }));
    await visit(a, "/settings?tab=user", a.getByRole("heading", { name: "Anggota", exact: true }));
    await live(a);

    // Settings: the theme toggles once (and back), then a reload runs the inline theme script with the new value.
    const me = (await (await a.request.get("/api/me")).json()).user as { theme: string };
    try {
      await visit(a, "/settings", a.getByRole("heading", { name: "Pengaturan", exact: true }));
      const next = (await a.locator("html").getAttribute("data-theme")) === "dark" ? "Terang" : "Gelap";
      await a.getByRole("radio", { name: next }).check();
      await expect(a.locator("html")).toHaveAttribute("data-theme", next === "Gelap" ? "dark" : "light");
      await visit(a, "/settings", a.getByRole("radio", { name: next }));
      await expect(a.getByRole("radio", { name: next })).toBeChecked();
      await expect(a.locator("html")).toHaveAttribute("data-theme", next === "Gelap" ? "dark" : "light");
    } finally {
      const back = await a.request.patch("/api/me", { headers: H, data: { theme: me.theme } });
      expect(back.status(), await back.text()).toBe(200);
    }

    expect(await guest.violations(), "signed-out screens").toEqual([]);
    expect(await admin.violations(), "signed-in screens").toEqual([]);
  } finally {
    await admin.ctx.close();
    await guest.ctx.close();
  }
});

test("each document gets a fresh nonce and the exact policy", async ({ browser }) => {
  const { ctx, page, violations } = await watched(browser, adminState);
  try {
    const consoleLines: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") consoleLines.push(`${m.type()}: ${m.text()}`);
    });
    const seen = new Set<string>();
    for (const url of ["/login", "/login", "/", "/inbox"]) {
      const res = await page.goto(url);
      // Hydrated: React has attached its fiber to <body> (dev and production builds alike).
      await page.waitForFunction(() => Object.keys(document.body).some((k) => k.startsWith("__reactFiber")));
      const policy = res!.headers()["content-security-policy"] ?? "";
      const nonce = nonceOf(policy);
      expect(nonce, url).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(seen.has(nonce), `nonce reused on ${url}`).toBe(false);
      seen.add(nonce);
      expect(policy, url).toBe(cspHeader(nonce, { host: HOST, secure: false, dev: DEV }));
      // A nonce in a cached document is a known nonce: no shared cache may keep the HTML.
      expect(res!.headers()["cache-control"] ?? "", url).toContain("no-store");
      // The nonce stays on the server side of the proxy: the request header is not echoed back.
      expect(res!.headers()["x-nonce"], url).toBeUndefined();

      // Every <script> in the HTML carries this document's nonce — the theme script and Next's own.
      const html = await res!.text();
      const scripts = html.match(/<script\b[^>]*>/g) ?? [];
      expect(scripts.length, url).toBeGreaterThan(0);
      for (const tag of scripts) expect(tag, url).toContain(`nonce="${nonce}"`);
      expect(html, url).toContain("localStorage.getItem(\"pm-theme\")");
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", /^(light|dark)$/);
    expect(await violations()).toEqual([]);
    // The browser hides the nonce attribute after load; React must not report that as a hydration mismatch.
    expect(consoleLines.filter((l) => /nonce|hydrat/i.test(l))).toEqual([]);
    console.log(`csp: console errors/warnings on ${seen.size} documents (${DEV ? "dev" : "prod"}): ${JSON.stringify(consoleLines)}`);
  } finally {
    await ctx.close();
  }
});

test("an injected inline script without the nonce does not run and is reported", async ({ browser }) => {
  const { ctx, page, violations } = await watched(browser);
  try {
    await visit(page, "/login", page.getByRole("heading", { name: "Masuk" }));
    expect(await violations()).toEqual([]);
    const ran = await page.evaluate(async () => {
      const w = window as unknown as { __injected?: boolean; __handler?: boolean };
      const s = document.createElement("script");
      s.textContent = "window.__injected = true";
      document.body.appendChild(s);
      // An inline event handler is inline script too.
      const holder = document.createElement("div");
      holder.innerHTML = `<img src="/favicon.ico?csp" onload="window.__handler = true" onerror="window.__handler = true">`;
      document.body.appendChild(holder);
      await new Promise((r) => setTimeout(r, 500));
      return { script: w.__injected === true, handler: w.__handler === true };
    });
    expect(ran).toEqual({ script: false, handler: false });
    await expect.poll(async () => (await violations()).filter((v) => v.includes("script-src-elem")).length).toBeGreaterThan(0);
    await expect.poll(async () => (await violations()).filter((v) => v.includes("script-src-attr")).length).toBeGreaterThan(0);
  } finally {
    await ctx.close();
  }
});

test("the requester page also keeps frame-ancestors 'none' and X-Frame-Options DENY", async ({ browser, project }) => {
  const admin = await watched(browser, adminState);
  const { ctx, page, violations } = await watched(browser);
  try {
    const token = await requesterToken(admin.page, project);
    const res = await visit(page, `/r/${token}`, page.getByRole("heading", { level: 1, name: /Cek CSP pemohon/ }));
    const headers = await res.headersArray();
    // Both policies arrive and both are enforced: the page's own strict one and the app policy (separate headers
    // or one header with comma-separated policies, CSP3 §2.2 — the same to the browser).
    const csp = headers.filter((h) => h.name.toLowerCase() === "content-security-policy").flatMap((h) => h.value.split(/\s*,\s*/));
    expect(csp).toContain("frame-ancestors 'none'");
    const app = csp.find((v) => v.includes("'nonce-"));
    expect(app).toBe(cspHeader(nonceOf(app ?? ""), { host: HOST, secure: false, dev: DEV }));
    const xfo = headers.filter((h) => h.name.toLowerCase() === "x-frame-options").map((h) => h.value);
    expect(xfo).toEqual(["DENY"]);
    expect(res.headers()["cache-control"]).toContain("no-store");
    expect(res.headers()["x-robots-tag"]).toBe("noindex");
    expect(await violations()).toEqual([]);
  } finally {
    await ctx.close();
    await admin.ctx.close();
  }
});
