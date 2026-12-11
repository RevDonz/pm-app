import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  cardIn,
  column,
  createMember,
  createProject,
  dragCard,
  live,
  moveViaApi,
  MAILPIT,
  ORIGIN,
  snapshot,
  statusNamed,
  WIDE,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

let adminState: StorageState;
let member: E2EUser;

const test = base.extend<{ a: Page; b: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "Q"));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Dewi");
});

const uniq = () => Math.random().toString(36).slice(2, 8);

/** A task in "To Do", optionally with a requester email (always unique, so Mailpit can be filtered by it). */
async function seed(a: Page, project: TestProject, title: string, requesterEmail?: string) {
  const snap = await snapshot(a.request, project.id);
  const res = await a.request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title, status_id: statusNamed(snap, "To Do").id, ...(requesterEmail ? { requester_email: requesterEmail, requester_name: "Sari Pemohon" } : {}) },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as { id: string; key: string };
}

interface MailSummary {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}

/** Polls Mailpit until a message to `to` has exactly this subject. */
async function expectMail(to: string, subject: string) {
  await expect
    .poll(
      async () => {
        const list = await fetch(`${MAILPIT}/api/v1/messages?limit=200`).then((r) => r.json());
        return ((list.messages ?? []) as MailSummary[]).filter((m) => m.To.some((t) => t.Address === to)).map((m) => m.Subject);
      },
      { message: `email to ${to}`, timeout: 30_000 },
    )
    .toContain(subject);
}

/** The confirmation link token from the awaiting email sent to `to`. */
async function requesterToken(to: string): Promise<string> {
  let token = "";
  await expect
    .poll(
      async () => {
        const list = await fetch(`${MAILPIT}/api/v1/messages?limit=200`).then((r) => r.json());
        const msg = ((list.messages ?? []) as MailSummary[]).find((m) => m.To.some((t) => t.Address === to) && m.Subject.includes("Mohon konfirmasi"));
        if (!msg) return "";
        const full = await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`).then((r) => r.json());
        token = /\/r\/([A-Za-z0-9_-]+)/.exec(`${full.Text}\n${full.HTML}`)?.[1] ?? "";
        return token;
      },
      { message: `confirmation link for ${to}`, timeout: 30_000 },
    )
    .not.toBe("");
  return token;
}

async function statusOf(a: Page, project: TestProject, itemId: string) {
  const snap = await snapshot(a.request, project.id);
  const st = snap.statuses.find((s) => s.id === snap.items.find((i) => i.id === itemId)?.status_id);
  return st?.name;
}

const panel = (p: Page) => p.getByRole("dialog", { name: /^[A-Z0-9]+-\d+ / });

async function openBoard(p: Page, project: TestProject, title: string) {
  await p.goto(`/p/${project.key}`);
  await expect(cardIn(p, "To Do", title)).toBeVisible();
  await live(p);
}

test("mention notifies member", async ({ a, b, project }) => {
  const item = await seed(a, project, "Mention uji");
  const me = await (await b.request.get("/api/me")).json();
  const handle: string = (me.user ?? me).handle;
  const unread = async () => (await (await b.request.get("/api/notifications/unread-count")).json()).unread_count as number;
  const before = await unread();

  // B watches the board: the sidebar is live there, and an open panel would hide it from assistive technology.
  await b.goto(`/p/${project.key}`);
  await expect(cardIn(b, "To Do", "Mention uji")).toBeVisible();
  await live(b);
  const inbox = b.getByRole("link", { name: /^Inbox/ });

  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);
  const box = panel(a).getByRole("textbox", { name: "Komentar baru" });
  await box.click();
  await a.keyboard.type(`Tolong cek @${handle.slice(0, 3)}`);
  await expect(a.getByRole("listbox", { name: "Sebut anggota" })).toBeVisible();
  await a.keyboard.press("Enter");
  await expect(a.getByRole("listbox", { name: "Sebut anggota" })).toBeHidden();
  await a.keyboard.type("soal ini");
  await panel(a).getByRole("button", { name: "Kirim komentar" }).click();

  // The comment is in A's list and the box is empty again.
  const mine = panel(a).getByRole("list", { name: "Daftar komentar" });
  await expect(mine.getByText("Tolong cek")).toBeVisible();
  await expect(mine.getByText(`@${handle}`)).toBeVisible();
  await expect(box).toHaveText("");

  // B's sidebar badge went up by one, live, with no reload.
  await expect(inbox).toContainText(`${before + 1} belum dibaca`);
  expect(await unread()).toBe(before + 1);

  // And the comment is in B's panel when it opens.
  await cardIn(b, "To Do", "Mention uji").click();
  await expect(panel(b).getByRole("list", { name: "Daftar komentar" }).getByText("Tolong cek")).toBeVisible();
});

test("a typed comment is not lost when the panel closes", async ({ a, project }) => {
  const item = await seed(a, project, "Draf komentar");
  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);
  const box = panel(a).getByRole("textbox", { name: "Komentar baru" });
  await box.click();
  await a.keyboard.type("Belum selesai diketik");

  await panel(a).getByRole("button", { name: "Tutup", exact: true }).click();
  const confirm = a.getByRole("dialog", { name: "Buang komentar yang belum dikirim?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Lanjut menyunting" }).click();
  await expect(confirm).toBeHidden();
  await expect(box).toContainText("Belum selesai diketik");
  await expect(a).toHaveURL(/item=/);

  await panel(a).getByRole("button", { name: "Tutup", exact: true }).click();
  await confirm.getByRole("button", { name: "Buang" }).click();
  await expect(panel(a)).toBeHidden();
});

test("an unsaved requester email (blur commits a valid one, so use an invalid one) asks before the panel closes", async ({ a, project }) => {
  const item = await seed(a, project, "Draf pemohon");
  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);
  await panel(a).getByRole("textbox", { name: "Email pemohon" }).fill("bukan-email");

  await panel(a).getByRole("button", { name: "Tutup", exact: true }).click();
  const confirm = a.getByRole("dialog", { name: "Buang perubahan pemohon?" });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("Nama atau email pemohon yang belum disimpan akan hilang.");
  await confirm.getByRole("button", { name: "Lanjut menyunting" }).click();
  await expect(panel(a).getByRole("textbox", { name: "Email pemohon" })).toHaveValue("bukan-email");

  await panel(a).getByRole("button", { name: "Tutup", exact: true }).click();
  await confirm.getByRole("button", { name: "Buang" }).click();
  await expect(panel(a)).toBeHidden();
});

test("awaiting dialog requires requester email then sends", async ({ a, project }) => {
  const item = await seed(a, project, "Selesai perlu konfirmasi");
  await openBoard(a, project, "Selesai perlu konfirmasi");

  // No requester email yet: the awaiting dialog asks for one.
  await dragCard(a, cardIn(a, "To Do", "Selesai perlu konfirmasi"), column(a, "Menunggu Konfirmasi"));
  const dialog = a.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Kirim", exact: true }).click();
  await expect(dialog.getByText("Email pemohon wajib diisi")).toBeVisible();
  await dialog.getByLabel("Email pemohon").fill("bukan-email");
  await dialog.getByRole("button", { name: "Kirim", exact: true }).click();
  await expect(dialog.getByText("Format email pemohon tidak valid")).toBeVisible();
  expect(await statusOf(a, project, item.id)).toBe("To Do");

  const requester = `pemohon-${uniq()}@e2e.test`;
  await dialog.getByLabel("Nama pemohon").fill("Sari Pemohon");
  await dialog.getByLabel("Email pemohon").fill(requester);
  await dialog.getByLabel("Catatan untuk pemohon").fill("Silakan dicek ya");
  const subject = `[${item.key}] Mohon konfirmasi: Selesai perlu konfirmasi`;
  await expect(dialog.getByText(subject, { exact: true })).toBeVisible(); // the preview shows the exact subject
  await dialog.getByRole("button", { name: "Kirim", exact: true }).click();

  // The card is in Menunggu Konfirmasi, and the email goes out.
  await expect(dialog).toBeHidden();
  await expect(cardIn(a, "Menunggu Konfirmasi", "Selesai perlu konfirmasi")).toBeVisible();
  await expectMail(requester, subject);
  expect(await statusOf(a, project, item.id)).toBe("Menunggu Konfirmasi");

  // The panel shows the requester, the pending confirmation and its countdown.
  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a).getByLabel("Email pemohon")).toHaveValue(requester);
  await expect(panel(a).getByText(/Menunggu · sisa \d+ hari/)).toBeVisible();
});

test("drop on Done with requester opens awaiting dialog", async ({ a, project }) => {
  const requester = `pemohon-${uniq()}@e2e.test`;
  const item = await seed(a, project, "Punya pemohon", requester);
  await openBoard(a, project, "Punya pemohon");

  await dragCard(a, cardIn(a, "To Do", "Punya pemohon"), column(a, "Done"));
  const dialog = a.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(requester)).toBeVisible();
  await expect(dialog.getByLabel("Email pemohon")).toHaveCount(0); // already known

  // Esc cancels: nothing moved.
  await a.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(cardIn(a, "To Do", "Punya pemohon")).toBeVisible();
  expect(await statusOf(a, project, item.id)).toBe("To Do");
});

test("close without confirmation requires reason", async ({ a, project }) => {
  const first = await seed(a, project, "Tutup lewat dialog", `pemohon-${uniq()}@e2e.test`);
  await openBoard(a, project, "Tutup lewat dialog");

  // From the awaiting dialog.
  await dragCard(a, cardIn(a, "To Do", "Tutup lewat dialog"), column(a, "Done"));
  await a.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" }).getByRole("button", { name: "Tutup tanpa konfirmasi…" }).click();
  const close = a.getByRole("dialog", { name: "Tutup tanpa konfirmasi" });
  await expect(close).toBeVisible();
  await close.getByRole("button", { name: "Tutup tanpa konfirmasi" }).click();
  await expect(close.getByText("Isi alasan menutup tanpa konfirmasi")).toBeVisible();
  await close.getByLabel("Alasan").fill("   ");
  await close.getByRole("button", { name: "Tutup tanpa konfirmasi" }).click();
  await expect(close.getByText("Isi alasan menutup tanpa konfirmasi")).toBeVisible();
  expect(await statusOf(a, project, first.id)).toBe("To Do");
  await close.getByLabel("Alasan").fill("Pemohon sudah setuju lewat telepon");
  await close.getByRole("button", { name: "Tutup tanpa konfirmasi" }).click();
  await expect(close).toBeHidden();
  await expect(cardIn(a, "Done", "Tutup lewat dialog")).toBeVisible();
  expect(await statusOf(a, project, first.id)).toBe("Done");

  // An item already waiting goes straight to the reason dialog (no confirmation_pending error).
  const second = await seed(a, project, "Sudah menunggu", `pemohon-${uniq()}@e2e.test`);
  await moveViaApi(a.request, second.id, statusNamed(await snapshot(a.request, project.id), "Menunggu Konfirmasi").id);
  await expect(cardIn(a, "Menunggu Konfirmasi", "Sudah menunggu")).toBeVisible();
  await dragCard(a, cardIn(a, "Menunggu Konfirmasi", "Sudah menunggu"), column(a, "Done"));
  await expect(a.getByRole("dialog", { name: "Kirim konfirmasi ke pemohon" })).toHaveCount(0);
  const direct = a.getByRole("dialog", { name: "Tutup tanpa konfirmasi" });
  await expect(direct).toBeVisible();
  await direct.getByLabel("Alasan").fill("Dibahas di rapat");
  await direct.getByRole("button", { name: "Tutup tanpa konfirmasi" }).click();
  await expect(cardIn(a, "Done", "Sudah menunggu")).toBeVisible();
  expect(await statusOf(a, project, second.id)).toBe("Done");
});

test("cancel notifies requester by default", async ({ a, project }) => {
  const requester = `pemohon-${uniq()}@e2e.test`;
  const item = await seed(a, project, "Batal dengan kabar", requester);
  await openBoard(a, project, "Batal dengan kabar");

  await dragCard(a, cardIn(a, "To Do", "Batal dengan kabar"), column(a, "Dibatalkan"));
  const dialog = a.getByRole("dialog", { name: "Batalkan task?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Beri tahu pemohon")).toBeChecked();
  await dialog.getByRole("button", { name: "Batalkan task" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => statusOf(a, project, item.id)).toBe("Dibatalkan");
  await expectMail(requester, `[${item.key}] Permintaan dibatalkan: Batal dengan kabar`);
});

test("a reply to the requester is marked and emailed, and the checkbox goes with the requester", async ({ a, project }) => {
  const requester = `pemohon-${uniq()}@e2e.test`;
  const item = await seed(a, project, "Balas pemohon", requester);
  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);

  const box = panel(a).getByRole("textbox", { name: "Komentar baru" });
  await box.click();
  await a.keyboard.type("Kami sedang menyelidiki");
  await panel(a).getByLabel("Kirim ke pemohon").check();
  await panel(a).getByRole("button", { name: "Kirim komentar" }).click();
  const row = panel(a).getByRole("list", { name: "Daftar komentar" }).getByRole("listitem").filter({ hasText: "Kami sedang menyelidiki" });
  await expect(row.getByText("dikirim ke pemohon")).toBeVisible();
  await expectMail(requester, `[${item.key}] Balasan dari tim developer: Balas pemohon`);

  // The panel no longer offers the checkbox once the requester is gone.
  const email = panel(a).getByLabel("Email pemohon");
  await email.fill("");
  await email.press("Enter");
  await expect(panel(a).getByLabel("Kirim ke pemohon")).toHaveCount(0);
});

test("a requester's reply shows live with the Pemohon badge", async ({ a, b, project, request }) => {
  const requester = `pemohon-${uniq()}@e2e.test`;
  const item = await seed(a, project, "Pemohon membalas", requester);
  await moveViaApi(a.request, item.id, statusNamed(await snapshot(a.request, project.id), "Menunggu Konfirmasi").id);
  const token = await requesterToken(requester);

  await b.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(b)).toBeVisible();
  await live(b);
  const list = panel(b).getByRole("list", { name: "Daftar komentar" });
  await expect(list).toHaveCount(0); // no comments yet

  // The requester answers from the public page's API (no session).
  const res = await request.post(`/api/r/${token}/reply`, { headers: { Origin: ORIGIN }, data: { comment: "Mohon dipercepat ya" } });
  expect(res.status(), await res.text()).toBeLessThan(300);

  const row = panel(b).locator('[data-kind="requester"]').filter({ hasText: "Mohon dipercepat ya" });
  await expect(row).toBeVisible(); // live, no reload
  await expect(row.getByText("Pemohon", { exact: true })).toBeVisible();
  await expect(row.getByText("Sari Pemohon")).toBeVisible();
});

test("an untouched comment edit box does not block closing, a changed one does", async ({ a, project }) => {
  const item = await seed(a, project, "Sunting komentar");
  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);
  await panel(a).getByRole("textbox", { name: "Komentar baru" }).click();
  await a.keyboard.type("Komentar awal");
  await panel(a).getByRole("button", { name: "Kirim komentar" }).click();
  const row = panel(a).getByRole("list", { name: "Daftar komentar" }).getByRole("listitem").filter({ hasText: "Komentar awal" });
  await expect(row).toBeVisible();

  await row.getByRole("button", { name: "Sunting komentar" }).click();
  await expect(panel(a).getByRole("textbox", { name: "Sunting komentar" })).toBeVisible();
  await panel(a).getByRole("button", { name: "Tutup", exact: true }).click();
  await expect(panel(a)).toBeHidden(); // nothing changed: no question

  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);
  await row.getByRole("button", { name: "Sunting komentar" }).click();
  await panel(a).getByRole("textbox", { name: "Sunting komentar" }).click();
  await a.keyboard.press("ControlOrMeta+End");
  await a.keyboard.type(" diubah");
  await panel(a).getByRole("button", { name: "Tutup", exact: true }).click();
  await expect(a.getByRole("dialog", { name: "Buang komentar yang belum dikirim?" })).toBeVisible();
});

test("a requester name without email is kept and explained", async ({ a, project }) => {
  const item = await seed(a, project, "Pemohon tanpa email");
  await a.goto(`/p/${project.key}?item=${item.key}`);
  await expect(panel(a)).toBeVisible();
  await live(a);
  const name = panel(a).getByLabel("Nama pemohon");
  await name.fill("Budi");
  await name.press("Enter");
  await expect(panel(a).getByText("Tanpa email — pemohon tidak menerima email konfirmasi.")).toBeVisible();
  await expect.poll(async () => ((await snapshot(a.request, project.id)).items.find((i) => i.id === item.id) as { requester?: { name: string } | null } | undefined)?.requester?.name).toBe("Budi");

  await a.goto(`/p/${project.key}`);
  const card = cardIn(a, "To Do", "Pemohon tanpa email");
  await expect(card).toContainText("Pemohon: Budi");
  await expect(card).toContainText("Tanpa email — pemohon tidak menerima email konfirmasi.");
});
