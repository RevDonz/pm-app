import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ADMIN_STATE_FILE, collectCspViolations, createMember, createProject, expectNoPageOverflow, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Every Fase 3c screen at 390, 1024 and 1440 px, light and dark (plan 3c T25): no CSP violation, no axe
// violation, no horizontal page overflow, and a screenshot under test-results/3c-screens/ for design review.
// Behaviour is covered by api-tokens, webhooks, import-csv, import and api-docs.

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const JIRA = path.resolve(__dirname, "fixtures/jira-sample.csv");
const SIZES = [
  [390, 844],
  [1024, 768],
  [1440, 900],
] as const;

let adminState: StorageState;
let member: E2EUser;
let project: TestProject;

// No trace: it would keep secrets and session cookies of the run in test-results/.
test.use({ trace: "off" });

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Layar");
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  try {
    project = await createProject(ctx.request, "S");
    // A paused webhook to loopback: nothing is sent while the screens are taken.
    const made = await ctx.request.post(`/api/projects/${project.id}/webhooks`, { headers: { Origin: ORIGIN }, data: { url: "http://127.0.0.1:9/layar", event_types: ["item.created"] } });
    expect(made.status(), await made.text()).toBe(201);
    const id = (await made.json()).webhook.id;
    expect((await ctx.request.patch(`/api/webhooks/${id}`, { headers: { Origin: ORIGIN }, data: { state: "paused" } })).status()).toBe(200);
  } finally {
    await ctx.close();
  }
  const mine = await browser.newContext({ baseURL: ORIGIN, storageState: member.state });
  try {
    const res = await mine.request.post("/api/me/tokens", {
      headers: { Origin: ORIGIN },
      data: { name: "Skrip laporan mingguan", scope: "read", project_ids: null, expires_in_days: 30, current_password: member.password },
    });
    expect(res.status()).toBe(201);
  } finally {
    await mine.close();
  }
});

async function open(browser: Browser, state: StorageState, [width, height]: readonly [number, number], theme: "light" | "dark") {
  const phone = width < 768;
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: state, viewport: { width, height }, isMobile: phone, hasTouch: phone, colorScheme: theme });
  await ctx.addInitScript((t) => localStorage.setItem("pm-theme", t), theme);
  return { ctx, page: await ctx.newPage() };
}

/** axe, overflow and a screenshot of the screen as it is. `secrets` are blanked out of the picture. */
async function check(page: Page, name: string): Promise<void> {
  const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  // Selectors only: the node's HTML could put a secret in the report.
  expect.soft(r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(" ")) })), name).toEqual([]);
  await expectNoPageOverflow(page);
  await page.screenshot({ path: `test-results/3c-screens/${name}.png`, fullPage: true, mask: [page.locator("[data-secret]")] });
}

for (const theme of ["light", "dark"] as const) {
  for (const size of SIZES) {
    const at = `${size[0]}-${theme}`;

    test(`token screens at ${at}`, async ({ browser }) => {
      const { ctx, page } = await open(browser, member.state, size, theme);
      try {
        const violations = await collectCspViolations(page);
        await page.goto("/settings?tab=token");
        const section = page.getByRole("region", { name: "Token API" });
        await expect(section).toBeVisible();
        await check(page, `tokens-${at}`);
        await section.getByRole("button", { name: "Buat token" }).click();
        await expect(page.getByRole("dialog", { name: "Buat token" })).toBeVisible();
        await check(page, `token-form-${at}`);
        expect(await violations()).toEqual([]);
      } finally {
        await ctx.close();
      }
    });

    test(`admin tokens, webhooks, import and docs at ${at}`, async ({ browser }) => {
      test.setTimeout(90_000);
      const { ctx, page } = await open(browser, adminState, size, theme);
      try {
        const violations = await collectCspViolations(page);
        await page.goto("/settings?tab=semua-token");
        await expect(page.getByText("Skrip laporan mingguan").first()).toBeVisible();
        await check(page, `admin-tokens-${at}`);

        await page.goto(`/p/${project.key}/settings`);
        const hooks = page.getByRole("region", { name: "Webhook", exact: true });
        await expect(hooks.getByRole("list", { name: "Daftar webhook" })).toBeVisible();
        await check(page, `webhooks-${at}`);
        await hooks.getByRole("button", { name: /^Detail webhook/ }).click();
        await expect(page.getByRole("dialog", { name: /^Webhook ke / })).toBeVisible();
        await check(page, `webhook-detail-${at}`);

        await page.goto(`/p/${project.key}/import`);
        await expect(page.getByRole("radio", { name: "Jira" })).toBeVisible();
        await check(page, `import-source-${at}`);
        await page.getByRole("radio", { name: "Jira" }).check();
        await page.getByLabel(/pilih berkas/).setInputFiles(JIRA);
        // Preview only: nothing is imported, and the api allows few previews a minute, so only one width asks.
        if (size[0] === 1440 && theme === "light") {
          await page.getByRole("button", { name: "Lanjut", exact: true }).click();
          await expect(page.getByRole("heading", { name: "Petakan status" })).toBeVisible();
          await check(page, `import-status-${at}`);
        } else {
          await expect(page.getByTestId("picked-file")).toBeVisible();
          await check(page, `import-file-${at}`);
        }

        await page.goto("/docs/api");
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await check(page, `api-docs-${at}`);
        expect(await violations()).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }
}
