import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createMember, createPage, createProject, expectSaved, openEditor, ORIGIN, pageBox, type E2EUser, type StorageState } from "./helpers";
import { openYClient, typeParagraph } from "./yclient";

// Pages in Ctrl+K (spec §5.6.10).

let adminState: StorageState;
let member: E2EUser;

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Cari");
});

const unique = () => `kuaci${Math.random().toString(36).slice(2, 8)}`;
const palette = (p: Page) => p.locator("[data-palette]");
const combobox = (p: Page) => palette(p).getByRole("combobox");
const group = (p: Page) => palette(p).getByRole("group", { name: "Halaman" });
const rows = (p: Page) => palette(p).locator('[role="option"][data-kind="page"]');

/** Ctrl+K once the page listens (a press before hydration reaches the browser, not the app). */
async function openPalette(p: Page) {
  await expect(async () => {
    if ((await palette(p).count()) === 0) await p.keyboard.press("Control+k");
    await expect(combobox(p)).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

test("a unique word typed in a page is found by Ctrl+K in the 'Halaman' group with a snippet within 15 s, and opens it", async ({ browser }) => {
  const word = unique();
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  const other = await browser.newContext({ baseURL: ORIGIN, storageState: member.state });
  try {
    const project = await createProject(admin.request, "Q");
    const id = await createPage(admin.request, project.id, "Catatan gudang");
    const a = await admin.newPage();
    await openEditor(a, project.key, id);
    await pageBox(a).click();
    const typedAt = Date.now();
    await a.keyboard.type(`stok ${word} tinggal sedikit`);
    await expectSaved(a, 15_000);

    const b = await other.newPage();
    await b.goto("/inbox");
    await openPalette(b);
    await combobox(b).fill(word);
    await expect(rows(b)).toHaveCount(1, { timeout: Math.max(1, 15_000 - (Date.now() - typedAt)) });
    await expect(group(b)).toContainText("Catatan gudang");
    await expect(rows(b)).toContainText("di isi: …");
    await expect(rows(b).locator("mark")).toContainText(word);
    const took = Date.now() - typedAt;
    test.info().annotations.push({ type: "found after", description: `${took} ms from the first key` });
    await rows(b).click();
    await expect(b).toHaveURL(new RegExp(`/p/${project.key}/pages/${id}$`));
    await expect(pageBox(b)).toContainText(word, { timeout: 30_000 });
  } finally {
    await admin.close();
    await other.close();
  }
});

test("a non-member never sees a private project's page in the palette", async ({ browser }) => {
  const word = unique();
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  const other = await browser.newContext({ baseURL: ORIGIN, storageState: member.state });
  try {
    const open = await createProject(admin.request, "Q");
    const closed = await createProject(admin.request, "Q", { isPrivate: true });
    for (const [project, title] of [
      [open, "Jadwal piket"],
      [closed, "Gaji direksi"],
    ] as const) {
      // One page with the word in its title and one with it only in its text.
      await createPage(admin.request, project.id, `${title} ${word}`);
      const inText = await createPage(admin.request, project.id, `${title} isi`);
      const client = await openYClient(admin.request, inText);
      try {
        await client.synced();
        typeParagraph(client.doc, `angka ${word} di dalam`);
        await expect.poll(() => client.stateless.some((s) => /"saved","content_rev":[1-9]/.test(s)), { timeout: 15_000 }).toBe(true);
      } finally {
        client.close();
      }
    }

    // The admin, a member of both, finds all four.
    const a = await admin.newPage();
    await a.goto("/inbox");
    await openPalette(a);
    await combobox(a).fill(word);
    await expect(rows(a)).toHaveCount(4);

    const b = await other.newPage();
    await b.goto("/inbox");
    await openPalette(b);
    await combobox(b).fill(word);
    await expect(rows(b)).toHaveCount(2);
    await expect(palette(b)).not.toContainText("Gaji direksi");
    await expect(palette(b)).not.toContainText(closed.key);
    const api = await other.request.get(`/api/search?q=${word}`);
    expect(api.status()).toBe(200);
    expect(await api.text()).not.toContain("Gaji direksi");
  } finally {
    await admin.close();
    await other.close();
  }
});
