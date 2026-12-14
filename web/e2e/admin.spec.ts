import { expect, test as base, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  createItem,
  createMember,
  createProject,
  INVITE_LINK,
  linkIn,
  live,
  mailsTo,
  ORIGIN,
  snapshot,
  statusNamed,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";

// A is the admin (cookies from global-setup), B a member invited through Mailpit.
let adminState: StorageState;
let member: E2EUser;

const uniq = () => Math.random().toString(36).slice(2, 8);

const test = base.extend<{ a: Page; b: Page; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request));
    await ctx.close();
  },
  a: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: { width: 1280, height: 800 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  b: async ({ browser }, provide) => {
    const ctx: BrowserContext = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1280, height: 800 } });
    await provide(await ctx.newPage());
    await ctx.close();
  },
});

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Budi");
});

/**
 * Users a test is about to make admin (by name). afterEach turns any of them
 * that is still admin back into a member, so a test that fails half way never
 * leaves a second admin behind ("the last admin…" counts the admins).
 */
const promoted = new Set<string>();

async function adminRequest<T>(browser: Browser, fn: (ctx: BrowserContext) => Promise<T>): Promise<T> {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}

test.afterEach(async ({ browser }) => {
  if (promoted.size === 0) return;
  try {
    await adminRequest(browser, async (ctx) => {
      const users: { id: string; name: string; role: string }[] = await (await ctx.request.get("/api/users")).json();
      for (const u of users.filter((x) => promoted.has(x.name) && x.role === "admin")) {
        const res = await ctx.request.patch(`/api/users/${u.id}`, { headers: { Origin: ORIGIN }, data: { role: "member" } });
        expect(res.status(), `restore ${u.name} to member: ${await res.text()}`).toBeLessThan(300);
      }
    });
  } finally {
    promoted.clear();
  }
});

/** The invite token from the mail sent to `to`, read from Mailpit (searched by recipient). */
async function inviteToken(to: string): Promise<string> {
  let token = "";
  await expect.poll(async () => (token = await linkIn(to, INVITE_LINK)), { message: `invite mail for ${to}`, timeout: 30_000 }).not.toBe("");
  return token;
}

test("admin invites member who accepts via email link", async ({ a, browser }) => {
  const email = `undangan-${uniq()}@e2e.test`;
  const name = `Citra ${uniq()}`;
  await a.goto("/settings?tab=user");
  await expect(a.getByRole("heading", { name: "Anggota", exact: true })).toBeVisible();

  // A bad address is refused with the server's text and nothing is sent.
  await a.getByLabel("Email").fill("bukan-email");
  await a.getByRole("button", { name: "Kirim undangan" }).click();
  await expect(a.locator("p[role=alert]")).toContainText(/email/i);

  await a.getByLabel("Email").fill(email);
  await a.locator("#invite-role").selectOption("member");
  await a.getByRole("button", { name: "Kirim undangan" }).click();
  await expect(a.getByRole("status").filter({ hasText: `Undangan dibuat untuk ${email}. Email dikirim di latar belakang.` })).toBeVisible();

  const token = await inviteToken(email);

  const ctx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 1280, height: 800 } });
  const invitee = await ctx.newPage();
  await invitee.goto(`/invite/${token}`);
  await invitee.getByLabel("Nama").fill(name);
  await invitee.getByLabel("Password").fill("rahasia123");
  await invitee.getByRole("button", { name: "Buat akun" }).click();
  await expect(invitee.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await ctx.close();

  // And the new member can log in with the chosen password.
  const fresh = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 1280, height: 800 } });
  const login = await fresh.newPage();
  await login.goto("/login");
  await login.getByLabel("Email").fill(email);
  await login.getByLabel("Password").fill("rahasia123");
  await login.getByRole("button", { name: "Masuk" }).click();
  await expect(login.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  // A member sees no admin tab and no access to the members tab.
  await expect(login.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  await login.goto("/settings?tab=user");
  await expect(login.getByText("Anda tidak punya akses")).toBeVisible();
  await expect(login.getByRole("navigation", { name: "Bagian pengaturan" }).getByRole("link", { name: "User" })).toHaveCount(0);
  await fresh.close();

  // The address is taken now.
  await a.reload();
  await a.getByLabel("Email").fill(email);
  await a.getByRole("button", { name: "Kirim undangan" }).click();
  await expect(a.locator("p[role=alert]")).toContainText("Email sudah terdaftar");
  await expect(a.getByText(name)).toBeVisible();
});

test("deactivated member socket is kicked to login", async ({ a, browser, project }) => {
  const victim = await createMember(browser, adminState, "Dewi");
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: victim.state, viewport: { width: 1280, height: 800 } });
  const b = await ctx.newPage();
  // Record B's socket frames: the kick must arrive as a live session_revoked frame.
  const frames: string[] = [];
  b.on("websocket", (ws) => ws.on("framereceived", (f) => frames.push(String(f.payload))));
  await b.goto(`/p/${project.key}`);
  await expect(b.getByRole("heading", { name: new RegExp(project.name) })).toBeVisible();
  // Positive readiness: the socket is open and the board subscription was confirmed.
  await expect.poll(() => frames.some((f) => f.includes('"type":"subscribed"')), { message: "B socket subscribed" }).toBe(true);
  await live(b);
  await expect(b).toHaveURL(new RegExp(`/p/${project.key}$`));

  await a.goto("/settings?tab=user");
  await a.getByRole("button", { name: `Nonaktifkan ${victim.name}` }).click();
  const dialog = a.getByRole("dialog", { name: "Nonaktifkan anggota" });
  await expect(dialog).toContainText(`Nonaktifkan ${victim.name}? Ia akan langsung keluar dari semua perangkat.`);
  await dialog.getByRole("button", { name: "Nonaktifkan" }).click();
  await expect(a.getByText(victim.name)).toHaveCount(0);

  // B did nothing: the socket was closed and the page went to the login screen.
  await expect(b).toHaveURL(/\/login/);
  expect(frames.some((f) => f.includes('"type":"session_revoked"'))).toBe(true);
  await ctx.close();

  // You cannot deactivate yourself: there is no button on your own row.
  await expect(a.getByRole("button", { name: /^Nonaktifkan Admin E2E/ })).toHaveCount(0);
});

test("private project invisible to non-member", async ({ a, b }) => {
  const key = "PV" + uniq().toUpperCase().replace(/[^A-Z0-9]/g, "X");
  const name = `Rahasia ${key}`;

  // The admin creates it from the sidebar dialog.
  await a.goto("/");
  await a.getByRole("button", { name: "Proyek baru" }).click();
  const dialog = a.getByRole("dialog", { name: "Proyek baru" });
  await dialog.getByLabel("Nama proyek").fill("Billing Portal");
  await expect(dialog.getByLabel("Kode proyek")).toHaveValue("BP"); // suggested from the name
  await dialog.getByLabel("Nama proyek").fill(name);
  await dialog.getByLabel("Kode proyek").fill(key.toLowerCase());
  await expect(dialog.getByLabel("Kode proyek")).toHaveValue(key);
  await dialog.getByLabel("Proyek privat").check();
  await dialog.getByRole("button", { name: "Buat proyek" }).click();
  await expect(a).toHaveURL(new RegExp(`/p/${key}$`));
  await expect(a.getByRole("heading", { name: new RegExp(name) })).toBeVisible();
  await expect(a.getByRole("navigation", { name: "Navigasi utama" }).getByRole("link", { name: new RegExp(name) })).toBeVisible();

  // A key that is taken is refused in the form.
  await a.getByRole("button", { name: "Proyek baru" }).click();
  const again = a.getByRole("dialog", { name: "Proyek baru" });
  await again.getByLabel("Nama proyek").fill("Lain");
  await again.getByLabel("Kode proyek").fill(key);
  await again.getByRole("button", { name: "Buat proyek" }).click();
  await expect(again.getByText("Kode proyek sudah dipakai")).toBeVisible();
  await again.getByLabel("Kode proyek").fill("1");
  await again.getByRole("button", { name: "Buat proyek" }).click();
  await expect(again.getByText("Kode proyek harus 2–10 huruf/angka, diawali huruf")).toBeVisible();
  await again.getByRole("button", { name: "Batal" }).click();

  // B (not a member): not in the sidebar, and the direct URL says so.
  await b.goto("/");
  await expect(b.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await expect(b.getByRole("navigation", { name: "Navigasi utama" }).getByText(name)).toHaveCount(0);
  await b.goto(`/p/${key}`);
  await expect(b.getByText("Proyek tidak ditemukan")).toBeVisible();
  await b.goto(`/p/${key}/settings`);
  await expect(b.getByText("Proyek tidak ditemukan")).toBeVisible();

  // Adding B as a member makes it appear live, without a reload.
  await b.goto("/");
  await expect(b.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await live(b);
  await a.getByRole("link", { name: "Pengaturan proyek" }).click();
  await expect(a.getByRole("heading", { name: "Pengaturan proyek", level: 2 })).toBeVisible();
  // The last member of a private project cannot be removed.
  await a.getByRole("button", { name: "Keluarkan Admin E2E" }).click();
  await expect(a.locator("p[role=alert]")).toContainText("Proyek privat harus punya minimal satu anggota");
  await a.getByLabel("Tambah anggota").selectOption({ label: member.name });
  await a.getByRole("button", { name: "Tambah", exact: true }).click();
  await expect(a.getByRole("list", { name: "Daftar anggota proyek" }).getByText(member.name)).toBeVisible();
  await expect(b.getByRole("navigation", { name: "Navigasi utama" }).getByRole("link", { name: new RegExp(name) })).toBeVisible();
});

test("member cannot create project", async ({ b }) => {
  await b.goto("/");
  await expect(b.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await expect(b.getByRole("button", { name: "Proyek baru" })).toHaveCount(0);
  const res = await b.request.post("/api/projects", {
    headers: { Origin: ORIGIN },
    data: { name: "Gelap", key: "GLP" + uniq().toUpperCase().replace(/[^A-Z0-9]/g, "X"), emoji: "🕶️", is_private: false },
  });
  expect(res.status()).toBe(403);
});

test("member sees project settings read-only but manages labels", async ({ b, project }) => {
  await b.goto(`/p/${project.key}/settings`);
  await expect(b.getByRole("heading", { name: "Pengaturan proyek", level: 2 })).toBeVisible();
  await expect(b.getByRole("button", { name: "Simpan", exact: true })).toHaveCount(0);
  await expect(b.getByLabel("Tambah anggota")).toHaveCount(0);
  await expect(b.getByLabel("Proyek privat")).toHaveCount(0);

  const labels = b.getByRole("list", { name: "Daftar label" });
  const name = `Penting ${uniq()}`;
  await b.getByLabel("Nama label").fill(name);
  await b.getByRole("radio", { name: "Hijau" }).check({ force: true });
  await expect(b.getByRole("radio", { name: "Hijau" })).toBeChecked();
  await b.getByRole("button", { name: "Tambah label" }).click();
  await expect(labels.getByText(name, { exact: true })).toBeVisible();

  // The same name again is refused with the server's text.
  await b.getByLabel("Nama label").fill(name);
  await b.getByRole("button", { name: "Tambah label" }).click();
  await expect(b.locator("p[role=alert]")).toContainText("Nama label sudah dipakai");
  await b.getByLabel("Nama label").fill("");

  // Rename and recolour.
  await b.getByRole("button", { name: `Ubah label ${name}` }).click();
  const renamed = `${name} v2`;
  await b.getByLabel("Nama label").first().fill(renamed);
  await b.getByRole("radio", { name: "Merah", exact: true }).first().check({ force: true });
  await b.getByRole("button", { name: "Simpan", exact: true }).click();
  const row = labels.getByRole("listitem").filter({ hasText: renamed });
  await expect(row).toBeVisible();
  await expect(row.locator("span[aria-hidden][style]")).toHaveCSS("background-color", "rgb(180, 35, 24)");

  // Delete asks first.
  await b.getByRole("button", { name: `Hapus label ${renamed}` }).click();
  const confirm = b.getByRole("dialog", { name: "Hapus label" });
  await confirm.getByRole("button", { name: "Batal" }).click();
  await expect(row).toBeVisible();
  await b.getByRole("button", { name: `Hapus label ${renamed}` }).click();
  await b.getByRole("dialog", { name: "Hapus label" }).getByRole("button", { name: "Hapus", exact: true }).click();
  await expect(labels.getByText(renamed)).toHaveCount(0);
});

/** The member's own settings as the server has them. */
async function meOf(p: Page): Promise<{ id: string; handle: string; name: string; theme: string; email_notify_kinds: string[] }> {
  const res = await p.request.get("/api/me");
  expect(res.status()).toBe(200);
  return (await res.json()).user;
}

/** Puts the member's settings back over the API (afterwards, whatever the test did or where it failed). */
async function restoreMe(p: Page, patch: Record<string, unknown>): Promise<void> {
  const res = await p.request.patch("/api/me", { headers: { Origin: ORIGIN }, data: patch });
  expect(res.status(), `restore member settings: ${await res.text()}`).toBe(200);
}

test("settings: theme applies at once and the name is validated", async ({ b }) => {
  const original = await meOf(b);
  try {
    await b.goto("/settings");
    await expect(b.getByRole("heading", { name: "Pengaturan", exact: true })).toBeVisible();
    await b.getByRole("radio", { name: "Gelap" }).check();
    await expect(b.locator("html")).toHaveAttribute("data-theme", "dark");
    await b.reload();
    await expect(b.getByRole("radio", { name: "Gelap" })).toBeChecked();
    await b.getByRole("radio", { name: "Terang" }).check();
    await expect(b.locator("html")).toHaveAttribute("data-theme", "light");

    // Name: an empty name is refused, a new one is kept.
    await b.getByLabel("Nama", { exact: true }).fill("   ");
    await b.getByRole("button", { name: "Simpan nama" }).click();
    await expect(b.getByText("Nama wajib diisi")).toBeVisible();
    await b.getByLabel("Nama", { exact: true }).fill(member.name);
    await b.getByRole("button", { name: "Simpan nama" }).click();
    await expect.poll(async () => (await meOf(b)).name).toBe(member.name);
  } finally {
    // Put the member back the way it was for the other tests.
    await restoreMe(b, { theme: original.theme, name: original.name });
  }
});

test("email preferences: a turned-off kind sends no email", async ({ a, b, project }) => {
  const original = await meOf(b);
  try {
    await b.goto("/settings");
    const group = b.getByRole("group", { name: "Kirim email ke Anda saat:" });
    const mentioned = group.getByRole("switch", { name: "Anda di-mention" });
    await expect(mentioned).toBeChecked();
    await mentioned.click();
    await expect(mentioned).not.toBeChecked();
    await expect(b.getByText("Menyimpan…")).toHaveCount(0);
    await expect.poll(async () => (await meOf(b)).email_notify_kinds).not.toContain("mentioned");
    await b.reload();
    await expect(group.getByRole("switch", { name: "Anda di-mention" })).not.toBeChecked();
    await expect(group.getByRole("switch", { name: "Anda di-assign ke task" })).toBeChecked();
    await expect(b.getByText("Notifikasi di dalam aplikasi tetap selalu muncul.")).toBeVisible();

    const me = await meOf(b);
    expect(me.email_notify_kinds).not.toContain("mentioned");
    const snap = await snapshot(a.request, project.id);
    const todo = statusNamed(snap, "To Do").id;
    const mentionedItem = await createItem(a.request, project.id, "Disebut tanpa email", todo);
    const unread = async () => Number((await (await b.request.get("/api/notifications/unread-count")).json()).unread_count);
    const unreadBefore = await unread();
    const doc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Cek " }, { type: "mention", attrs: { id: me.id, label: me.handle } }] }],
    };
    const res = await a.request.post(`/api/items/${mentionedItem.id}/comments`, { headers: { Origin: ORIGIN }, data: { body: doc } });
    expect(res.status(), await res.text()).toBeLessThan(300);
    // The in-app notification still arrives.
    await expect.poll(unread, { timeout: 20_000 }).toBeGreaterThan(unreadBefore);
    const mentionShownAt = Date.now();

    // The assignment kind is still on: that email arrives. Subjects start with "[KEY] " (api/internal/mail/render.go).
    const assigned = await a.request.post(`/api/projects/${project.id}/items`, {
      headers: { Origin: ORIGIN },
      data: { title: "Ditugaskan dengan email", status_id: todo, assignee_ids: [me.id] },
    });
    expect(assigned.status(), await assigned.text()).toBe(201);
    const assignedItem = await assigned.json();
    const subjects = async () => (await mailsTo(member.email)).map((m) => m.Subject);
    await expect.poll(async () => (await subjects()).some((x) => x.startsWith(`[${assignedItem.key}] `)), { timeout: 20_000 }).toBe(true);

    // The deliberate quiet window: 10 s after the mention showed up in the inbox, still no email about it.
    await b.waitForTimeout(Math.max(0, 10_000 - (Date.now() - mentionShownAt)));
    expect((await subjects()).filter((x) => x.startsWith(`[${mentionedItem.key}] `))).toEqual([]);

    // Turning it back on in the page works too.
    await group.getByRole("switch", { name: "Anda di-mention" }).click();
    await expect(group.getByRole("switch", { name: "Anda di-mention" })).toBeChecked();
    await expect.poll(async () => (await meOf(b)).email_notify_kinds).toContain("mentioned");
  } finally {
    // Put the member back the way it was for the other tests, whatever happened above.
    await restoreMe(b, { email_notify_kinds: original.email_notify_kinds });
  }
});

test("inbox shows a mention live, groups it, and marks it read on click", async ({ a, b, project }) => {
  const snap = await snapshot(a.request, project.id);
  const item = await createItem(a.request, project.id, "Uji inbox", statusNamed(snap, "To Do").id);
  const me = (await (await b.request.get("/api/me")).json()).user;

  await b.goto("/inbox");
  await expect(b.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible();
  await live(b);
  const before = Number((await (await b.request.get("/api/notifications/unread-count")).json()).unread_count);

  // A mentions B on the item; B's open inbox gets it without a reload.
  const mention = async (before: string) => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: `${before} ` },
            { type: "mention", attrs: { id: me.id, label: me.handle } },
            { type: "text", text: " soal ini" },
          ],
        },
      ],
    };
    const res = await a.request.post(`/api/items/${item.id}/comments`, { headers: { Origin: ORIGIN }, data: { body: doc } });
    expect(res.status(), await res.text()).toBeLessThan(300);
  };
  await mention("Tolong cek");

  const group = b.getByRole("list", { name: "Notifikasi" }).getByRole("listitem").filter({ hasText: "Uji inbox" }).first();
  await expect(group.getByText(`Admin E2E menyebut Anda`)).toBeVisible();
  await expect(group.getByText("Tolong cek")).toBeVisible();
  await expect(group.getByText("Belum dibaca")).toBeVisible();
  await expect(b.getByRole("link", { name: /^Inbox/ })).toContainText(`${before + 1} belum dibaca`);

  // Opening the row goes to the item and marks only that row read. It is about a comment: the comments show even
  // for a reader who keeps that section folded.
  await b.evaluate(() => localStorage.setItem("pm-panel-sections", JSON.stringify({ comments: false })));
  await group.getByRole("link", { name: /menyebut Anda/ }).click();
  await expect(b).toHaveURL(new RegExp(`/p/${project.key}\\?item=${item.key}#komentar$`));
  await expect(b.getByRole("dialog").locator('[data-panel-section="Komentar"] h3 button')).toHaveAttribute("aria-expanded", "true");
  await expect(b.getByRole("dialog").locator('[data-panel-section="Komentar"] h3 button')).toBeInViewport();
  await expect.poll(async () => Number((await (await b.request.get("/api/notifications/unread-count")).json()).unread_count)).toBe(before);

  // "Tandai semua dibaca" clears the badge.
  await mention("Satu lagi");
  await b.goto("/inbox");
  await expect(b.getByText("Satu lagi")).toBeVisible();
  await expect(b.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible();
  await b.getByRole("button", { name: "Tandai semua dibaca" }).click();
  await expect(b.getByText("Belum dibaca")).toHaveCount(0);
  await expect(b.getByRole("link", { name: /^Inbox/ })).not.toContainText("belum dibaca");
  expect(Number((await (await b.request.get("/api/notifications/unread-count")).json()).unread_count)).toBe(0);
});



async function usersOf(page: Page): Promise<{ id: string; name: string; role: string }[]> {
  return (await page.request.get("/api/users")).json();
}

test("admin promotes a member to Admin and back", async ({ a }) => {
  const who = await createMember(a.context().browser()!, adminState, "Eka");
  promoted.add(who.name);
  await a.goto("/settings?tab=user");
  const select = a.getByLabel(`Peran ${who.name}`);
  await expect(select).toHaveValue("member");
  await select.focus();
  await select.selectOption("admin");
  await expect(select).toHaveValue("admin");
  await expect(select).toBeFocused(); // the select stays enabled (and focused) while saving
  await expect.poll(async () => (await usersOf(a)).find((u) => u.name === who.name)?.role).toBe("admin");
  await a.reload();
  await expect(a.getByLabel(`Peran ${who.name}`)).toHaveValue("admin");
  await a.getByLabel(`Peran ${who.name}`).selectOption("member");
  await expect.poll(async () => (await usersOf(a)).find((u) => u.name === who.name)?.role).toBe("member");
  await a.reload();
  await expect(a.getByLabel(`Peran ${who.name}`)).toHaveValue("member");
});

test("the last admin has Anggota disabled with a hint", async ({ a }) => {
  expect((await usersOf(a)).filter((u) => u.role === "admin")).toHaveLength(1);
  await a.goto("/settings?tab=user");
  const own = a.getByLabel("Peran Admin E2E");
  await expect(own).toHaveValue("admin");
  await expect(own.locator("option[value=member]")).toBeDisabled();
  await expect(a.getByText("Harus ada minimal satu admin aktif.")).toBeVisible();
});

test("a refused role change shows the server's reason in the row (409 last_admin, then 403)", async ({ a }) => {
  const who = await createMember(a.context().browser()!, adminState, "Gita");
  promoted.add(who.name); // the PATCH is answered by the route below, but should one slip through, it is undone
  await a.goto("/settings?tab=user");
  const select = a.getByLabel(`Peran ${who.name}`);
  const row = a.getByRole("listitem").filter({ has: select });
  await expect(select).toHaveValue("member");

  let reply: { status: number; code: string; message: string } = { status: 409, code: "last_admin", message: "pesan server" };
  await a.route(`**/api/users/*`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    return route.fulfill({ status: reply.status, contentType: "application/json", body: JSON.stringify({ error: { code: reply.code, message: reply.message } }) });
  });

  await select.selectOption("admin");
  await expect(row.getByRole("alert")).toHaveText("Harus ada minimal satu admin aktif.");
  await expect(select).toHaveValue("member");

  reply = { status: 403, code: "forbidden", message: "Anda tidak punya akses" };
  await select.selectOption("admin");
  await expect(row.getByRole("alert")).toHaveText("Anda tidak punya akses");
  await expect(select).toHaveValue("member");
});

test("demoting yourself asks first and lands on the home page", async ({ a, browser }) => {
  const who = await createMember(browser, adminState, "Fani");
  promoted.add(who.name);
  await a.goto("/settings?tab=user");
  await a.getByLabel(`Peran ${who.name}`).selectOption("admin");
  await expect(a.getByLabel(`Peran ${who.name}`)).toHaveValue("admin");

  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: who.state, viewport: { width: 1280, height: 800 } });
  const b = await ctx.newPage();
  await b.goto("/settings?tab=user");
  const select = b.getByLabel(`Peran ${who.name}`);
  await expect(select).toHaveValue("admin");

  await select.selectOption("member");
  const dialog = b.getByRole("dialog", { name: "Turunkan peran Anda jadi Anggota?" });
  await expect(dialog).toContainText("Anda tidak bisa lagi mengelola anggota dan pengaturan. Admin lain bisa mengembalikannya.");
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(select).toHaveValue("admin");
  await expect(select).toBeFocused();

  await select.selectOption("member");
  await b.getByRole("dialog", { name: "Turunkan peran Anda jadi Anggota?" }).getByRole("button", { name: "Ya, turunkan" }).click();
  await expect(b).toHaveURL(/\/$/);
  await expect(b.getByRole("heading", { name: "Navigasi utama" })).toBeVisible();
  await expect(b.getByText("Anda tidak punya akses")).toHaveCount(0);
  await expect(b.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  await b.goto("/settings?tab=user");
  await expect(b.getByText("Anda tidak punya akses")).toBeVisible();
  await ctx.close();
});
