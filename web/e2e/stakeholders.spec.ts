import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { ADMIN_STATE_FILE, createItem, createMember, createProject, expectNoPageOverflow, openSection, ORIGIN, type E2EUser, type StorageState, type TestProject } from "./helpers";

// Pengaturan tabs, the admin-managed stakeholder list, and picking a requester from it.

const PHONE = { width: 390, height: 844 };
const uniq = () => Math.random().toString(36).slice(2, 8);

let adminState: StorageState;
let member: E2EUser;
let project: TestProject;

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Pemilih");
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  try {
    project = await createProject(ctx.request, "K");
  } finally {
    await ctx.close();
  }
});

const tabs = (page: Page) => page.getByRole("navigation", { name: "Bagian pengaturan" });
const requester = async (page: Page, itemId: string) =>
  (await (await page.request.get(`/api/items/${itemId}`)).json()).item.requester as { name: string; email: string } | null;

test("admin keeps the list; a member picks from it, and the task keeps its copy", async ({ browser }) => {
  const id = uniq();
  const name = `Sari ${id}`;
  const email = `sari-${id}@e2e.test`;
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1280, height: 800 } });
  const own = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1280, height: 800 } });
  try {
    const a = await admin.newPage();
    await a.goto("/settings");
    // The tabs are links: keyboard alone reaches Stakeholder.
    await tabs(a).getByRole("link", { name: "Stakeholder" }).focus();
    await a.keyboard.press("Enter");
    await expect(a).toHaveURL(/\/settings\?tab=stakeholder$/);
    await a.getByLabel("Nama", { exact: true }).fill(name);
    await a.getByLabel("Email", { exact: true }).fill(email.toUpperCase());
    await a.getByRole("button", { name: "Tambah" }).click();
    await expect(a.getByRole("button", { name: `Ubah ${name}` })).toBeVisible();
    await a.getByLabel("Nama", { exact: true }).fill("Kembar");
    await a.getByLabel("Email", { exact: true }).fill(email);
    await a.getByRole("button", { name: "Tambah" }).click();
    await expect(a.getByText("Email sudah ada di daftar stakeholder")).toBeVisible();

    const b = await own.newPage();
    await b.goto("/settings");
    await expect(tabs(b).getByRole("link", { name: "Stakeholder" })).toHaveCount(0);
    await b.goto("/settings?tab=stakeholder");
    await expect(b.getByText("Anda tidak punya akses")).toBeVisible();
    const refused = await b.request.post("/api/stakeholders", { headers: { Origin: ORIGIN }, data: { name: "X", email: `x-${id}@e2e.test` } });
    expect(refused.status()).toBe(403);

    const item = await createItem(a.request, project.id, `Pilih pemohon ${id}`);
    await b.goto(`/p/${project.key}?item=${item.key}`);
    const panel = b.getByRole("dialog");
    await openSection(panel, "Pemohon");
    const box = panel.getByRole("combobox", { name: "Pilih dari stakeholder" });
    await box.fill(id);
    // Esc closes the list, not the task.
    await box.press("Escape");
    await expect(panel.getByRole("listbox")).toHaveCount(0); // the panel's native selects have options of their own
    await expect(panel).toBeVisible();
    await box.fill(id);
    await box.press("Enter");
    await expect(panel.getByRole("list", { name: "Daftar pemohon" })).toContainText(email);
    await expect.poll(() => requester(b, item.id)).toMatchObject({ name, email });

    // Deleting the entry leaves the task as it is.
    await a.reload();
    await a.getByRole("button", { name: `Hapus ${name}` }).click();
    await a.getByRole("dialog", { name: "Hapus stakeholder" }).getByRole("button", { name: "Hapus" }).click();
    await expect(a.getByRole("button", { name: `Ubah ${name}` })).toHaveCount(0);
    expect(await requester(b, item.id)).toMatchObject({ name, email });
  } finally {
    await admin.close();
    await own.close();
  }
});

test("an admin's typed requester is kept only when asked", async ({ browser }) => {
  const id = uniq();
  const email = `baru-${id}@e2e.test`;
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1280, height: 800 } });
  try {
    const a = await admin.newPage();
    const listed = async () => ((await (await a.request.get("/api/stakeholders")).json()) as { email: string }[]).map((s) => s.email);
    const item = await createItem(a.request, project.id, `Simpan pemohon ${id}`);
    await a.goto(`/p/${project.key}?item=${item.key}`);
    const panel = a.getByRole("dialog");
    await openSection(panel, "Pemohon");
    await panel.getByLabel("Email pemohon").fill(email);
    const keep = panel.getByRole("checkbox", { name: "Simpan ke daftar stakeholder" });
    await expect(keep).not.toBeChecked();
    await panel.getByRole("button", { name: "Tambah pemohon" }).click();
    await expect.poll(() => requester(a, item.id)).toMatchObject({ email });
    expect(await listed()).not.toContain(email);

    // A second typed requester, this time with the box ticked: the list gets it once the requester is added.
    const second = `baru2-${id}@e2e.test`;
    await panel.getByRole("button", { name: "Tambah manual" }).click();
    await panel.getByLabel("Email pemohon").fill(second);
    await panel.getByRole("checkbox", { name: "Simpan ke daftar stakeholder" }).check();
    await panel.getByRole("button", { name: "Tambah pemohon" }).click();
    await expect(panel.getByText("Tersimpan di daftar stakeholder.")).toBeVisible();
    expect(await listed()).toContain(second);
    expect(await listed()).not.toContain(email);
  } finally {
    await admin.close();
  }
});

test("390px: every tab is reachable and nothing overflows", async ({ browser }) => {
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE });
  try {
    const a = await admin.newPage();
    await a.goto("/settings");
    for (const [label, url] of [
      ["Token API", /tab=token$/],
      ["User", /tab=user$/],
      ["Stakeholder", /tab=stakeholder$/],
      ["Semua token", /tab=semua-token$/],
      ["Akun", /\/settings$/],
    ] as const) {
      await tabs(a).getByRole("link", { name: label, exact: true }).click();
      await expect(a).toHaveURL(url);
      await expect(tabs(a).getByRole("link", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
      await expectNoPageOverflow(a);
    }
    // Old links land on their tab.
    await a.goto("/admin/members");
    await expect(a).toHaveURL(/\/settings\?tab=user$/);
    await a.goto("/admin/tokens");
    await expect(a).toHaveURL(/\/settings\?tab=semua-token$/);
  } finally {
    await admin.close();
  }
});

test("an admin imports columns pasted from a spreadsheet; a second time adds nobody", async ({ browser }) => {
  const id = uniq();
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: PHONE });
  try {
    const a = await admin.newPage();
    await a.goto("/settings?tab=stakeholder");
    const pasted = `Nama\tEmail\nImpor Satu ${id}\tsatu-${id}@e2e.test\nImpor Dua ${id}\tdua-${id}@e2e.test`;
    await a.getByRole("button", { name: "Impor", exact: true }).click();
    const dialog = a.getByRole("dialog", { name: "Impor stakeholder" });
    await dialog.getByRole("textbox", { name: "Daftar nama dan email" }).fill(pasted);
    await expect(dialog).toContainText("2 siap diimpor");
    await expectNoPageOverflow(a);
    await dialog.getByRole("button", { name: "Impor 2" }).click();
    await expect(dialog).toContainText("2 stakeholder ditambahkan.");
    await dialog.getByRole("textbox", { name: "Daftar nama dan email" }).fill(pasted);
    await expect(dialog).toContainText("0 siap diimpor · 2 sudah ada");
    await dialog.getByRole("textbox", { name: "Daftar nama dan email" }).press("Escape");
    await expect(a.getByRole("button", { name: `Ubah Impor Satu ${id}` })).toBeVisible();
  } finally {
    await admin.close();
  }
});
