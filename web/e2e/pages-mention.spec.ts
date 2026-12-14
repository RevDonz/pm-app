import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createMember, createPage, createProject, expectSaved, mailsTo, openEditor, ORIGIN, pageBox, type E2EUser, type StorageState } from "./helpers";

// @mention in a page (spec §5.6.6): the email and the inbox row.

let adminState: StorageState;

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

/** The page mention mails of one address (its invite mail is there too). */
const mentionMails = async (user: E2EUser) => (await mailsTo(user.email)).map((m) => m.Subject).filter((s) => s.includes("di halaman"));

/** The nodes of the stored page that mention somebody. */
async function storedMentions(page: Page, pageId: string): Promise<number> {
  const res = await page.request.get(`/api/pages/${pageId}`);
  return JSON.stringify((await res.json()).content ?? null).split('"mention"').length - 1;
}

async function mention(page: Page, user: E2EUser): Promise<void> {
  // The list closes at a space, so only the unique part of the name is typed.
  await page.keyboard.type(`@${user.name.split(" ")[1]}`);
  await page.getByRole("option").filter({ hasText: user.name }).click();
  await expect(pageBox(page).locator('[data-type="mention"]').filter({ hasText: user.name })).toBeVisible();
}

test("@mention sends one email 'Admin E2E menyebut Anda di halaman \"…\"' and shows an inbox row; mentioning again within the hour adds no email", async ({ browser }) => {
  // Two invited members and two rounds through the mail worker.
  test.setTimeout(90_000);
  const first = await createMember(browser, adminState, "Sebut");
  const second = await createMember(browser, adminState, "Saksi");
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1440, height: 900 } });
  const other = await browser.newContext({ baseURL: ORIGIN, storageState: first.state });
  try {
    const project = await createProject(admin.request, "M");
    const title = `Rapat mingguan ${project.key}`;
    const id = await createPage(admin.request, project.id, title);
    const subject = `Admin E2E menyebut Anda di halaman "${title}"`;
    const a = await admin.newPage();
    await openEditor(a, project.key, id);
    await pageBox(a).click();
    await a.keyboard.type("Tolong cek ");
    await mention(a, first);
    await expectSaved(a);
    await expect.poll(() => mentionMails(first), { message: "the mention mail", timeout: 30_000 }).toEqual([subject]);

    const b = await other.newPage();
    await b.goto("/inbox");
    const list = b.getByRole("list", { name: "Notifikasi" });
    const row = list.locator(`a[href="/p/${project.key}/pages/${id}"]`);
    await expect(row).toHaveCount(1);
    await expect(list.getByRole("heading", { name: `Halaman ${title}` })).toBeVisible();

    // Taken out, stored without it, and mentioned again.
    await pageBox(a).click();
    await a.keyboard.press("Control+a");
    await a.keyboard.press("Backspace");
    await expect.poll(() => storedMentions(a, id), { timeout: 20_000 }).toBe(0);
    await mention(a, first);
    await expect.poll(() => storedMentions(a, id), { timeout: 20_000 }).toBe(1);
    // Somebody mentioned after that: once their mail is here, one for the first would be too.
    await mention(a, second);
    await expect.poll(() => mentionMails(second), { message: "the later mail", timeout: 30_000 }).toEqual([subject]);
    expect(await mentionMails(first)).toEqual([subject]);

    await row.click();
    await expect(b).toHaveURL(new RegExp(`/p/${project.key}/pages/${id}$`));
    await expect(pageBox(b).locator('[data-type="mention"]').first()).toHaveText(`@${first.name}`, { timeout: 30_000 });
  } finally {
    await admin.close();
    await other.close();
  }
});
