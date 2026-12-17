import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  ADMIN_STATE_FILE,
  arrivedAt,
  cardIn,
  createProject,
  linkIn,
  live,
  moveViaApi,
  ORIGIN,
  REQUESTER_LINK,
  snapshot,
  statusNamed,
  trackCard,
  WIDE,
  type StorageState,
  type TestProject,
} from "./helpers";

let adminState: StorageState;

const uniq = () => Math.random().toString(36).slice(2, 8);

interface Seeded {
  id: string;
  key: string;
  title: string;
  requester: string;
}

const test = base.extend<{ dev: Page; project: TestProject; requesterCtx: BrowserContext }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "Z"));
    await ctx.close();
  },
  dev: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState, viewport: WIDE });
    await provide(await ctx.newPage());
    await ctx.close();
  },
  // The requester is a stranger: fresh context, no cookies, a phone-sized screen.
  requesterCtx: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await provide(ctx);
    await ctx.close();
  },
});

test.beforeAll(async () => {
  // The public routes allow 30 requests a minute per IP, and the chromium run of this
  // file just used that budget: let the window pass before the second browser starts.
  test.setTimeout(100_000);
  if (test.info().project.name !== "chromium") await new Promise((r) => setTimeout(r, 62_000));
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
});

/** A task for a unique requester, assigned to the admin so the inbox gets the requester's replies. */
async function seed(dev: Page, project: TestProject, title: string): Promise<Seeded> {
  const me = await (await dev.request.get("/api/me")).json();
  const requester = `pemohon-${uniq()}@e2e.test`;
  const snap = await snapshot(dev.request, project.id);
  const res = await dev.request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: {
      title,
      status_id: statusNamed(snap, "In Progress").id,
      requester_email: requester,
      requester_name: "Sari Pemohon",
      assignee_ids: [(me.user ?? me).id],
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const item = await res.json();
  return { id: item.id, key: item.key, title, requester };
}

async function askConfirmation(dev: Page, project: TestProject, item: Seeded) {
  await moveViaApi(dev.request, item.id, statusNamed(await snapshot(dev.request, project.id), "Menunggu Konfirmasi").id);
}

/** The /r/ token from the email to `to` whose subject contains `subject` (Mailpit searched by recipient). */
async function linkToken(to: string, subject: string): Promise<string> {
  let token = "";
  await expect
    .poll(async () => (token = await linkIn(to, REQUESTER_LINK, (s) => s.includes(subject))), { message: `link in "${subject}" for ${to}`, timeout: 30_000 })
    .not.toBe("");
  return token;
}

async function itemOf(dev: Page, id: string) {
  const res = await dev.request.get(`/api/items/${id}`);
  expect(res.status()).toBe(200);
  return (await res.json()).item as { version: number; status_id: string };
}

test("requester confirms from email link and developer sees Done live", async ({ dev, project, requesterCtx }) => {
  const item = await seed(dev, project, "Cetak ulang struk");
  await askConfirmation(dev, project, item);
  const token = await linkToken(item.requester, "Mohon konfirmasi");

  await dev.goto(`/p/${project.key}`);
  await expect(cardIn(dev, "Menunggu Konfirmasi", item.title)).toBeVisible();
  await live(dev);
  await trackCard(dev, item.id);

  const page = await requesterCtx.newPage();
  // When the confirm request leaves the requester's phone (the clock is shared with the developer's page).
  await page.addInitScript(() => {
    const orig = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (String(input).endsWith("/confirm")) (window as unknown as { __sentAt: number }).__sentAt = Date.now();
      return orig(input, init);
    };
  });
  const origins: Promise<string | undefined>[] = [];
  page.on("request", (q) => {
    if (q.method() === "POST") origins.push(q.allHeaders().then((h) => h["origin"]));
  });
  await page.goto(`/r/${token}`);
  await expect(page).toHaveTitle(`${item.key} · ${item.title}`, { timeout: 20_000 }); // the first load in a browser compiles the page in dev
  await expect(page.getByRole("heading", { level: 1 })).toContainText(item.title);
  await page.getByRole("button", { name: "Sudah sesuai" }).click();
  await expect(page.getByText("Yakin sudah sesuai?")).toBeVisible();
  await page.getByRole("button", { name: "Ya, sudah sesuai" }).click();
  await expect(page.getByText("Terima kasih! Permintaan Anda ditandai selesai 🎉")).toBeVisible();
  await expect(page.getByRole("button", { name: /sesuai/ })).toHaveCount(0);
  await expect(page.getByLabel("Status permintaan: Selesai")).toBeVisible();

  expect(await Promise.all(origins), "the POST carries the real Origin, not null").toEqual([ORIGIN]);
  const arrived = await arrivedAt(dev, "Done", 3000);
  const sentAt = await page.evaluate(() => (window as unknown as { __sentAt: number }).__sentAt);
  expect(arrived - sentAt, "developer's card reached Done after the confirm click (ms)").toBeLessThan(1000);
  await expect(cardIn(dev, "Done", item.title)).toBeVisible();
});

test("requester rejects with comment, card returns to In Progress, developer gets inbox item", async ({ dev, project, requesterCtx }) => {
  const item = await seed(dev, project, "Laporan bulanan");
  await askConfirmation(dev, project, item);
  const token = await linkToken(item.requester, "Mohon konfirmasi");
  const unread = async () => (await (await dev.request.get("/api/notifications/unread-count")).json()).unread_count as number;
  const before = await unread();

  const page = await requesterCtx.newPage();
  await page.goto(`/r/${token}`);
  await expect(page.getByText("Tim developer sudah selesai mengerjakan permintaan ini.")).toBeVisible();
  await expect(page.getByText(/Bila tidak dijawab sampai \d+ \w+ \d{4}.*WIB, permintaan ini otomatis ditandai selesai\./)).toBeVisible();
  await expect(page.getByLabel("Status permintaan: Menunggu konfirmasi Anda")).toBeVisible();
  await page.getByRole("button", { name: "Belum sesuai" }).click();
  const box = page.getByLabel("Tulis apa yang belum sesuai");
  await expect(box).toBeFocused();
  await page.getByRole("button", { name: "Kirim masukan" }).click(); // empty: nothing is sent
  await expect(page.locator("main").getByRole("alert")).toHaveText("Tulis apa yang belum sesuai");
  await box.fill("Totalnya masih salah,\nmohon dicek lagi");
  await expect(page.getByText("38/5000")).toBeVisible();
  await page.getByRole("button", { name: "Kirim masukan" }).click();

  await expect(page.getByText("Terima kasih, masukan Anda sudah kami terima. Tim akan mengerjakannya lagi dan mengabari Anda lewat email.")).toBeVisible();
  // The reply box starts collapsed behind a button.
  await expect(page.getByLabel("Balasan Anda")).toHaveCount(0);
  await page.getByRole("button", { name: "Tambah pesan" }).click();
  await expect(page.getByLabel("Balasan Anda")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sudah sesuai" })).toHaveCount(0);
  await expect(page.getByText("Totalnya masih salah,")).toBeVisible();
  await expect(page.getByLabel("Status permintaan: Sedang dikerjakan")).toBeVisible();

  const snap = await snapshot(dev.request, project.id);
  expect(snap.statuses.find((s) => s.id === (snap.items.find((i) => i.id === item.id))?.status_id)?.name).toBe("In Progress");
  await expect.poll(unread).toBeGreaterThan(before);
  const list = await (await dev.request.get("/api/notifications")).json();
  const rows = (list.notifications ?? list.items ?? list) as { item_key: string; kind: string }[];
  expect(rows.some((n) => n.item_key === item.key && n.kind === "requester_replied")).toBe(true);
});

test("a project busy with an import says so, keeps the text, and the second try goes through", async ({ dev, project, requesterCtx }) => {
  const item = await seed(dev, project, "Cetak ulang nota");
  await askConfirmation(dev, project, item);
  const token = await linkToken(item.requester, "Mohon konfirmasi");
  const page = await requesterCtx.newPage();
  await page.route("**/api/r/*/reject", (route) =>
    route.fulfill({ status: 503, headers: { "Retry-After": "5" }, json: { error: { code: "project_busy", message: "Proyek sedang sibuk. Coba lagi sebentar." } } }),
  );
  await page.goto(`/r/${token}`);
  await page.getByRole("button", { name: "Belum sesuai" }).click();
  await page.getByLabel("Tulis apa yang belum sesuai").fill("Tanggalnya salah");
  await page.getByRole("button", { name: "Kirim masukan" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Proyek sedang sibuk. Coba lagi sebentar." })).toBeVisible();
  await expect(page.getByLabel("Tulis apa yang belum sesuai")).toHaveValue("Tanggalnya salah");
  await page.unroute("**/api/r/*/reject");
  await page.getByRole("button", { name: "Kirim masukan" }).click();
  await expect(page.getByText("Terima kasih, masukan Anda sudah kami terima.")).toBeVisible();
});

test("a 'Belum sesuai' text survives a round that ended meanwhile", async ({ dev, project, requesterCtx }) => {
  const text = "Totalnya masih salah, mohon dicek lagi";
  const snap = await snapshot(dev.request, project.id);

  // 1) The developer moved the card back to In Progress while the requester typed.
  const moved = await seed(dev, project, "Laporan dipindah");
  await askConfirmation(dev, project, moved);
  const page = await requesterCtx.newPage();
  await page.goto(`/r/${await linkToken(moved.requester, "Mohon konfirmasi")}`);
  await page.getByRole("button", { name: "Belum sesuai" }).click();
  await page.getByLabel("Tulis apa yang belum sesuai").fill(text);
  await moveViaApi(dev.request, moved.id, statusNamed(snap, "In Progress").id);
  await page.getByRole("button", { name: "Kirim masukan" }).click();
  await expect(page.getByText("Konfirmasi ini sudah dijawab.", { exact: true })).toBeVisible();
  await expect(page.getByText("Konfirmasi ini sudah dijawab, tapi Anda masih bisa mengirim pesan ini ke tim.")).toBeVisible();
  await expect(page.getByLabel("Balasan Anda")).toHaveValue(text);
  await page.getByRole("button", { name: "Kirim balasan" }).click();
  await expect(page.getByText("Balasan Anda sudah terkirim. Terima kasih!")).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: text })).toBeVisible();

  // 2) The round was closed (Done without confirmation): read-only, ready to copy.
  const closed = await seed(dev, project, "Laporan ditutup");
  await askConfirmation(dev, project, closed);
  const page2 = await requesterCtx.newPage();
  await page2.goto(`/r/${await linkToken(closed.requester, "Mohon konfirmasi")}`);
  await page2.getByRole("button", { name: "Belum sesuai" }).click();
  await page2.getByLabel("Tulis apa yang belum sesuai").fill(text);
  const res = await dev.request.post(`/api/items/${closed.id}/move`, {
    headers: { Origin: ORIGIN },
    data: { status_id: statusNamed(snap, "Done").id, close_without_confirmation_reason: "Pemohon tidak bisa dihubungi" },
  });
  expect(res.status(), await res.text()).toBe(200);
  await page2.getByRole("button", { name: "Kirim masukan" }).click();
  await expect(page2.getByText("Konfirmasi ini sudah dijawab.", { exact: true })).toBeVisible();
  await expect(page2.getByRole("heading", { name: "Pesan Anda belum terkirim" })).toBeVisible();
  await expect(page2.getByRole("textbox", { name: "Pesan Anda belum terkirim" })).toHaveValue(text);
  await expect(page2.getByLabel("Balasan Anda")).toHaveCount(0);
});

test("developer reply appears on requester page", async ({ dev, project, requesterCtx }) => {
  const item = await seed(dev, project, "Tambah kolom alamat");
  const res = await dev.request.post(`/api/items/${item.id}/comments`, {
    headers: { Origin: ORIGIN },
    data: { body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Sedang kami kerjakan, <b>besok</b> selesai." }] }] }, to_requester: true },
  });
  expect(res.status(), await res.text()).toBe(201);
  const token = await linkToken(item.requester, "Balasan dari tim developer");

  const page = await requesterCtx.newPage();
  await page.goto(`/r/${token}`);
  await expect(page.getByText("Tim developer", { exact: true })).toBeVisible();
  // Rendered as text, never as markup.
  await expect(page.getByText("Sedang kami kerjakan, <b>besok</b> selesai.")).toBeVisible();
  await expect(page.locator("main b")).toHaveCount(0);
  // Working on it: reply box only.
  await expect(page.getByRole("button", { name: "Sudah sesuai" })).toHaveCount(0);
  await page.getByLabel("Balasan Anda").fill("Terima kasih, ditunggu ya");
  await page.getByRole("button", { name: "Kirim balasan" }).click();
  await expect(page.getByText("Balasan Anda sudah terkirim. Terima kasih!")).toBeVisible();
  await expect(page.getByText("Terima kasih, ditunggu ya")).toBeVisible();
  await expect(page.getByText("Sari Pemohon")).toBeVisible();
});

test("opening link twice does not change state", async ({ dev, project, requesterCtx }) => {
  const item = await seed(dev, project, "Cek tautan ganda");
  await askConfirmation(dev, project, item);
  const token = await linkToken(item.requester, "Mohon konfirmasi");
  const before = await itemOf(dev, item.id);

  const page = await requesterCtx.newPage();
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET" && r.url().includes("/api/")) writes.push(`${r.method()} ${r.url()}`);
  });
  await page.goto(`/r/${token}`);
  await expect(page.getByRole("button", { name: "Sudah sesuai" })).toBeVisible();
  await page.goto(`/r/${token}`);
  await expect(page.getByRole("button", { name: "Sudah sesuai" })).toBeVisible();
  // A link scanner fetching the page and the API directly.
  expect((await requesterCtx.request.get(`/r/${token}`)).status()).toBe(200);
  expect((await requesterCtx.request.get(`/api/r/${token}`)).status()).toBe(200);

  expect(writes).toEqual([]);
  expect(await itemOf(dev, item.id)).toEqual(before);
});

test("invalid token shows tautan tidak berlaku", async ({ requesterCtx }) => {
  const page = await requesterCtx.newPage();
  await page.goto("/r/bukan-tautan-yang-benar");
  await expect(page.getByText("Tautan ini sudah tidak dapat dipakai. Mungkin permintaannya sudah ditutup atau tautannya sudah diganti. Hubungi tim developer bila masih ada kendala.")).toBeVisible();
  await expect(page.locator("main").getByRole("button")).toHaveCount(0);
});

test("requester page is private: no referrer, no cache, no index, no session calls", async ({ requesterCtx }) => {
  const res = await requesterCtx.request.get("/r/bukan-tautan-yang-benar");
  expect(res.headers()["referrer-policy"]).toBe("no-referrer");
  expect(res.headers()["cache-control"]).toContain("no-store");
  expect(res.headers()["x-robots-tag"]).toBe("noindex");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

  const page = await requesterCtx.newPage();
  const calls: string[] = [];
  page.on("request", (r) => calls.push(new URL(r.url()).pathname));
  page.on("websocket", (w) => calls.push(`ws ${w.url()}`));
  await page.goto("/r/bukan-tautan-yang-benar");
  await expect(page.getByText("Tautan tidak berlaku", { exact: true })).toBeVisible();
  await expect(page.locator('meta[name="referrer"]')).toHaveAttribute("content", "no-referrer");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  expect(calls.filter((c) => c === "/api/me" || c.startsWith("ws ") && !c.includes("/_next/"))).toEqual([]);
});

// ---- several requesters: every one confirms, one rejection ends the round ----

interface Group {
  id: string;
  key: string;
  title: string;
  people: { name: string; email: string }[];
}

/** A task in In Progress with `n` requesters (the list goes in whole), assigned to the admin, moved to Menunggu Konfirmasi. */
async function seedGroup(dev: Page, project: TestProject, title: string, n: number): Promise<Group> {
  const me = await (await dev.request.get("/api/me")).json();
  const id = uniq();
  const people = Array.from({ length: n }, (_, i) => ({ name: `Pemohon${i + 1}`, email: `grup${i + 1}-${id}@e2e.test` }));
  const snap = await snapshot(dev.request, project.id);
  const res = await dev.request.post(`/api/projects/${project.id}/items`, {
    headers: { Origin: ORIGIN },
    data: { title, status_id: statusNamed(snap, "In Progress").id, requesters: people, assignee_ids: [(me.user ?? me).id] },
  });
  expect(res.status(), await res.text()).toBe(201);
  const item = await res.json();
  await moveViaApi(dev.request, item.id, statusNamed(await snapshot(dev.request, project.id), "Menunggu Konfirmasi").id);
  return { id: item.id, key: item.key, title, people };
}

async function statusName(dev: Page, project: TestProject, itemId: string) {
  const snap = await snapshot(dev.request, project.id);
  return snap.statuses.find((s) => s.id === snap.items.find((i) => i.id === itemId)?.status_id)?.name;
}

/** The public routes allow 30 requests a minute per IP and the tests above used the budget: let the window pass. */
async function freshBudget() {
  test.setTimeout(150_000);
  await new Promise((r) => setTimeout(r, 62_000));
}

test("two requesters: the first confirms and the task keeps waiting; the second confirms and it is Done", async ({ dev, project, requesterCtx }) => {
  await freshBudget();
  const item = await seedGroup(dev, project, "Dua konfirmasi", 2);
  const [first, second] = item.people;
  const t1 = await linkToken(first.email, "Mohon konfirmasi");
  const t2 = await linkToken(second.email, "Mohon konfirmasi");
  expect(t1).not.toBe(t2);

  const p1 = await requesterCtx.newPage();
  await p1.goto(`/r/${t1}`);
  await expect(p1.getByRole("heading", { level: 1 })).toContainText(item.title, { timeout: 20_000 });
  await expect(p1.getByText("0 dari 2 pemohon sudah mengonfirmasi")).toBeVisible();
  await p1.getByRole("button", { name: "Sudah sesuai" }).click();
  await p1.getByRole("button", { name: "Ya, sudah sesuai" }).click();
  await expect(p1.getByText("Anda sudah mengonfirmasi. Menunggu pemohon lain.")).toBeVisible();
  await expect(p1.getByText("1 dari 2 pemohon sudah mengonfirmasi")).toBeVisible();
  await expect(p1.getByRole("button", { name: "Sudah sesuai" })).toHaveCount(0);
  await expect(p1.getByRole("button", { name: "Belum sesuai" })).toHaveCount(0);
  // Opening the link again shows the same state, still no buttons.
  await p1.reload();
  await expect(p1.getByText("Anda sudah mengonfirmasi. Menunggu pemohon lain.")).toBeVisible();

  // The task is still waiting, with the progress in the panel.
  expect(await statusName(dev, project, item.id)).toBe("Menunggu Konfirmasi");
  await dev.goto(`/p/${project.key}?item=${item.key}`);
  const panel = dev.getByRole("dialog", { name: /^[A-Z0-9]+-\d+ / });
  await expect(panel.getByText("1 dari 2 pemohon sudah mengonfirmasi")).toBeVisible();
  await expect(panel.getByText("Menunggu: Pemohon2")).toBeVisible();

  const p2 = await requesterCtx.newPage();
  await p2.goto(`/r/${t2}`);
  await expect(p2.getByText("1 dari 2 pemohon sudah mengonfirmasi")).toBeVisible({ timeout: 20_000 });
  await p2.getByRole("button", { name: "Sudah sesuai" }).click();
  await p2.getByRole("button", { name: "Ya, sudah sesuai" }).click();
  await expect(p2.getByText("Terima kasih! Permintaan Anda ditandai selesai 🎉")).toBeVisible();
  await expect.poll(() => statusName(dev, project, item.id)).toBe("Done");
});

test("two requesters: one rejects and the task goes back to work; a comment shows the commenter's name to the other", async ({ dev, project, requesterCtx }) => {
  await freshBudget();
  const item = await seedGroup(dev, project, "Satu menolak", 2);
  const [first, second] = item.people;
  const t1 = await linkToken(first.email, "Mohon konfirmasi");
  const t2 = await linkToken(second.email, "Mohon konfirmasi");

  const p1 = await requesterCtx.newPage();
  await p1.goto(`/r/${t1}`);
  await p1.getByRole("button", { name: "Belum sesuai" }).click();
  await p1.getByLabel("Tulis apa yang belum sesuai").fill("Totalnya masih salah");
  await p1.getByRole("button", { name: "Kirim masukan" }).click();
  await expect(p1.getByText("Terima kasih, masukan Anda sudah kami terima", { exact: false })).toBeVisible();
  await expect.poll(() => statusName(dev, project, item.id)).toMatch(/^(In Progress|To Do)$/);

  // The other requester sees the same conversation, with the first one's name on the comment.
  const p2 = await requesterCtx.newPage();
  await p2.goto(`/r/${t2}`);
  await expect(p2.getByRole("list").getByText(first.name)).toBeVisible({ timeout: 20_000 });
  await expect(p2.getByText("Totalnya masih salah")).toBeVisible();
  await expect(p2.getByRole("button", { name: "Sudah sesuai" })).toHaveCount(0); // the round is over
});
