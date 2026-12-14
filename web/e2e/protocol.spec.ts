import { expect, test as base, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, column, createProject, live, ORIGIN, sysbar, type StorageState, type TestProject } from "./helpers";

// The protocol gate (spec §4.6, §5.0.6): this bundle speaks protocol 4; a
// server that reports a higher one means the tab runs an outdated app.

let adminState: StorageState;

const test = base.extend<{ project: TestProject; page: Page }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "PV"));
    await ctx.close();
  },
  page: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

test("the api and this bundle agree on protocol 4: no update bar", async ({ page, project }) => {
  const snap = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}/snapshot`) && r.ok());
  await page.goto(`/p/${project.key}`);
  expect(await (await snap).json()).toMatchObject({ protocol: 4, pages: [] });
  await live(page);
  await expect(column(page, "To Do")).toBeVisible();
  await expect(sysbar(page)).not.toContainText("Versi baru");
});

test("a server protocol above the bundle shows the update bar", async ({ page, project }) => {
  let rewritten = 0;
  await page.routeWebSocket("**/ws", (ws) => {
    const server = ws.connectToServer();
    // Server → page: pass every frame through, with the subscribed frame claiming protocol 5.
    server.onMessage((message) => {
      if (typeof message === "string") {
        const f = JSON.parse(message) as { type?: string; protocol?: number };
        if (f.type === "subscribed") {
          rewritten++;
          ws.send(JSON.stringify({ ...f, protocol: 5 }));
          return;
        }
      }
      ws.send(message);
    });
  });
  await page.goto(`/p/${project.key}`);
  await live(page);
  await expect(sysbar(page)).toContainText("Versi baru pm-app sudah tersedia");
  await expect(sysbar(page).getByRole("button", { name: "Muat ulang" })).toBeVisible();
  expect(rewritten).toBeGreaterThan(0);
});
