import { expect, test as base, type Page } from "@playwright/test";
import { ADMIN_STATE_FILE, cardIn, column, createItem, dragCard, moveViaApi, dragWithAutoscroll, expectNoPageOverflow, live, snapshot, statusNamed, sysbar, WIDE } from "./helpers";

const ORIGIN = "http://localhost:8780";

// The admin logged in once for the whole run (global-setup.ts): the server rate-limits logins.
const test = base.extend({
  storageState: async ({}, provide) => {
    await provide(ADMIN_STATE_FILE);
  },
});

/** A fresh project per test, so specs never depend on each other. */
async function newProjectWithId(page: Page): Promise<{ key: string; id: string }> {
  const key = "B" + Math.random().toString(36).slice(2, 8).toUpperCase().replace(/[^A-Z0-9]/g, "X");
  const res = await page.request.post("/api/projects", {
    headers: { Origin: ORIGIN },
    data: { name: `Papan ${key}`, key, emoji: "🧪", is_private: false },
  });
  expect(res.status()).toBe(201);
  return { key, id: (await res.json()).id };
}
const newProject = async (page: Page) => (await newProjectWithId(page)).key;

test("quick add creates card in under 10s", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);

  await expect(page.getByRole("heading", { name: "Belum ada task" })).toBeVisible();
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Invoice ganda QRIS !bug #tinggi");
  await input.press("Enter");

  const card = page.getByRole("link", { name: /Invoice ganda QRIS/ });
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card).toContainText("Bug");
  await expect(card).toContainText("Tinggi");
  await expect(card).toContainText(`${key}-1`);
  await expect(card).toHaveAttribute("href", new RegExp(`item=${key}-1$`));
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  // The empty-project hint goes away.
  await expect(page.getByRole("heading", { name: "Belum ada task" })).toBeHidden();
});

test("no quick add on Menunggu Konfirmasi, Done, Dibatalkan columns", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);

  for (const name of ["Backlog", "To Do", "In Progress", "In Review"]) {
    await expect(page.getByRole("combobox", { name: `Tambah task di ${name}` })).toBeVisible();
  }
  for (const name of ["Menunggu Konfirmasi", "Done", "Dibatalkan"]) {
    await expect(page.getByRole("heading", { name: new RegExp(name) })).toBeVisible();
    await expect(page.getByRole("combobox", { name: `Tambah task di ${name}` })).toHaveCount(0);
  }
  // Dibatalkan is collapsed until toggled.
  await expect(page.getByRole("button", { name: /Dibatalkan/ })).toHaveAttribute("aria-expanded", "false");
});

test("list view shows same items", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);

  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  for (const title of ["Satu tugas", "Dua tugas"]) {
    await input.fill(title);
    await input.press("Enter");
    await expect(page.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  }

  await page.getByRole("link", { name: "Daftar" }).click();
  await expect(page).toHaveURL(/view=list/);
  const table = page.getByRole("table", { name: "Daftar task" });
  await expect(table.getByRole("row", { name: /Satu tugas/ })).toContainText(`${key}-1`);
  await expect(table.getByRole("row", { name: /Dua tugas/ })).toContainText("To Do");
  await expect(table.getByRole("row")).toHaveCount(3); // header + 2

  // Quick add on top of the list, and sorting by title.
  await page.getByRole("combobox", { name: "Tambah task" }).fill("Tiga tugas");
  await page.getByRole("combobox", { name: "Tambah task" }).press("Enter");
  await expect(table.getByRole("row", { name: /Tiga tugas/ })).toBeVisible();
  await page.getByRole("button", { name: "Judul" }).click();
  await expect(page.getByRole("columnheader", { name: "Judul" })).toHaveAttribute("aria-sort", "ascending");
  await expect(table.getByRole("row").nth(1)).toContainText("Dua tugas");
});

test("N focuses the To Do quick add but not while typing", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const todo = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await expect(todo).toBeVisible();
  await page.keyboard.press("n");
  await expect(todo).toBeFocused();
  await expect(todo).toHaveValue(""); // the key itself was not typed
  await todo.fill("pernah");
  await page.keyboard.press("n");
  await expect(todo).toHaveValue("pernahn");
});

test("an invalid requester email is reported and the text is kept", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Cek tagihan req:bukan-email");
  await input.press("Enter");
  await expect(page.getByText("Format email pemohon tidak valid")).toBeVisible();
  await expect(input).toHaveValue("Cek tagihan req:bukan-email");
  await expect(page.getByRole("link", { name: /Cek tagihan/ })).toHaveCount(0);

  await input.fill("Cek tagihan req: Sari@Kantor.ID");
  await input.press("Enter");
  const card = page.getByRole("link", { name: /Cek tagihan/ });
  await expect(card).toContainText("✉️ sari");
  await expect(input).toHaveValue("");
});

test("unknown project key shows not found", async ({ page }) => {
  await page.goto("/p/TIDAKADA");
  await expect(page.getByText("Proyek tidak ditemukan")).toBeVisible();
});

test("drag card to In Progress persists after reload", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Pindah lewat drag");
  await input.press("Enter");
  await expect(cardIn(page, "To Do", "Pindah lewat drag")).toBeVisible();

  const moved = page.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  await dragCard(page, cardIn(page, "To Do", "Pindah lewat drag"), column(page, "In Progress"));
  expect((await moved).status()).toBe(200);
  await expect(cardIn(page, "In Progress", "Pindah lewat drag")).toBeVisible();
  await expect(cardIn(page, "To Do", "Pindah lewat drag")).toHaveCount(0);

  await page.reload();
  await expect(cardIn(page, "In Progress", "Pindah lewat drag")).toBeVisible();
  await expect(cardIn(page, "To Do", "Pindah lewat drag")).toHaveCount(0);
});

test("a drop in the gap between two cards lands in that gap, not at the end", async ({ page }) => {
  const { key, id } = await newProjectWithId(page);
  const todo = statusNamed(await snapshot(page.request, id), "To Do");
  for (const t of ["Celah A", "Celah B", "Celah C"]) await createItem(page.request, id, t, todo.id);
  await page.goto(`/p/${key}`);
  await live(page);
  const titles = async () => (await column(page, "To Do").getByRole("link").allTextContents()).map((t) => /Celah [ABC]/.exec(t)?.[0]);
  await expect.poll(titles).toEqual(["Celah A", "Celah B", "Celah C"]);

  // Drag A and release with the pointer in the 8 px gap between B and C (on no card).
  const a = (await cardIn(page, "To Do", "Celah A").boundingBox())!;
  const b = (await cardIn(page, "To Do", "Celah B").boundingBox())!;
  const c = (await cardIn(page, "To Do", "Celah C").boundingBox())!;
  const gapY = (b.y + b.height + c.y) / 2;
  expect(c.y - (b.y + b.height)).toBeGreaterThan(2);
  const x = a.x + a.width / 2;
  const moved = page.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  await page.mouse.move(x, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 12, a.y + a.height / 2 + 12, { steps: 3 });
  await page.mouse.move(x, gapY, { steps: 10 });
  await page.mouse.move(x, gapY + 0.5);
  await page.mouse.up();
  expect((await moved).status()).toBe(200);
  await expect.poll(titles).toEqual(["Celah B", "Celah A", "Celah C"]);
  await page.reload();
  await expect.poll(titles).toEqual(["Celah B", "Celah A", "Celah C"]);
});

test("the first card dropped in the gap just below it stays first", async ({ page }) => {
  const { key, id } = await newProjectWithId(page);
  const todo = statusNamed(await snapshot(page.request, id), "To Do");
  for (const t of ["Celah A", "Celah B", "Celah C"]) await createItem(page.request, id, t, todo.id);
  // Counted in the page when fetch is called (not when Playwright hears of the request).
  await page.addInitScript(() => {
    const w = window as unknown as { __moveCalls: number };
    w.__moveCalls = 0;
    const orig = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (/\/api\/items\/[^/]+\/move$/.test(url) && (init?.method ?? "GET") === "POST") w.__moveCalls++;
      return orig(input, init);
    };
  });
  await page.goto(`/p/${key}`);
  await live(page);
  const titles = async () => (await column(page, "To Do").getByRole("link").allTextContents()).map((t) => /Celah [ABC]/.exec(t)?.[0]);
  await expect.poll(titles).toEqual(["Celah A", "Celah B", "Celah C"]);

  const a = (await cardIn(page, "To Do", "Celah A").boundingBox())!;
  const b = (await cardIn(page, "To Do", "Celah B").boundingBox())!;
  const gapY = (a.y + a.height + b.y) / 2;
  const x = a.x + a.width / 2;
  await page.mouse.move(x, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 12, a.y + a.height / 2 + 12, { steps: 3 });
  await page.mouse.move(x, gapY, { steps: 10 });
  await page.mouse.move(x, gapY + 0.5);
  await page.mouse.up();
  // The drop has been handled once it is announced (Board's onDragEnd runs first and would have
  // started the move: useMoveItem only awaits the drop interceptor, microtasks, before fetch).
  await expect(page.getByText(/Celah A (dijatuhkan di|dikembalikan ke)/)).toBeAttached();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 0))); // let those microtasks run out
  expect(await page.evaluate(() => (window as unknown as { __moveCalls: number }).__moveCalls), "the drop at its own place sends no move").toBe(0);
  await expect.poll(titles).toEqual(["Celah A", "Celah B", "Celah C"]);
  await page.reload();
  await expect.poll(titles).toEqual(["Celah A", "Celah B", "Celah C"]);
});

test("a click on a card still opens it (no accidental drag)", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Cuma diklik");
  await input.press("Enter");
  await cardIn(page, "To Do", "Cuma diklik").click();
  await expect(page).toHaveURL(new RegExp(`item=${key}-1$`));
  // The click opened the item panel (the board stays on screen behind it, hidden from assistive tech while the panel is modal) and did not move the card.
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Judul" })).toHaveValue("Cuma diklik");
  await expect(page.getByRole("region", { name: /^\S*\s*To Do\b/, includeHidden: true }).getByRole("link", { name: "Cuma diklik", includeHidden: true })).toBeVisible();
});

test("keyboard: space lifts, arrows move, space drops", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Dengan keyboard");
  await input.press("Enter");
  const card = cardIn(page, "To Do", "Dengan keyboard");
  await expect(card).toBeVisible();

  await card.focus();
  const moved = page.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  await page.keyboard.press("Space");
  // dnd-kit listens for the arrows only from the task after the lift: wait for it, as a person does.
  await expect(page.getByText(/Dengan keyboard di kolom To Do, posisi 1 dari 1/)).toBeAttached();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByText(/Dengan keyboard di kolom In Progress, posisi 1 dari 1/)).toBeAttached();
  await page.keyboard.press("Space");
  expect((await moved).status()).toBe(200);

  await expect(cardIn(page, "In Progress", "Dengan keyboard")).toBeVisible();
  await expect(page.getByText(/Dengan keyboard dijatuhkan di kolom In Progress/)).toBeAttached();
  // Focus returns to the card in its new column, so the keyboard user keeps their place.
  await expect(cardIn(page, "In Progress", "Dengan keyboard")).toBeFocused();
  await page.reload();
  await expect(cardIn(page, "In Progress", "Dengan keyboard")).toBeVisible();
});

test("keyboard: Escape cancels a lifted card", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Batal angkat");
  await input.press("Enter");
  const card = cardIn(page, "To Do", "Batal angkat");
  await expect(card).toBeVisible(); // the saved card, not the optimistic one (which cannot be lifted)
  await card.focus();
  await page.keyboard.press("Space");
  // dnd-kit's keyboard sensor listens for arrows and Escape only from the task after the lift: wait for it.
  await expect(page.getByText(/Batal angkat di kolom To Do, posisi 1 dari 1/)).toBeAttached();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByText(/Batal angkat di kolom In Progress, posisi 1 dari 1/)).toBeAttached();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/Pemindahan .*Batal angkat dibatalkan/)).toBeAttached();
  await expect(card).toBeVisible();
  await expect(cardIn(page, "In Progress", "Batal angkat")).toHaveCount(0);
});

test("a move the server refuses rolls back and says why", async ({ page }) => {
  await page.setViewportSize(WIDE); // the target column must be on screen to drop on it
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Tanpa pemohon");
  await input.press("Enter");
  await expect(cardIn(page, "To Do", "Tanpa pemohon")).toBeVisible();

  // Dropping on Menunggu Konfirmasi opens the confirmation dialog now (19b), so the refusal is simulated:
  // the server answers 422 requester_required, exactly as it does for a move that skips the dialog.
  await page.route("**/api/items/*/move", (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "requester_required", message: "Task ini perlu email pemohon. Isi email pemohon dulu." } }),
    }),
  );
  await dragCard(page, cardIn(page, "To Do", "Tanpa pemohon"), column(page, "In Progress"));
  await expect(page.getByRole("alert").filter({ hasText: "email pemohon" })).toBeVisible();
  await expect(cardIn(page, "To Do", "Tanpa pemohon")).toBeVisible();
  await expect(cardIn(page, "In Progress", "Tanpa pemohon")).toHaveCount(0);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("board shows one column at a time with tabs; the move menu changes a card's column", async ({ page }) => {
    const key = await newProject(page);
    await page.goto(`/p/${key}?view=board`);

    const tabs = page.getByRole("tablist", { name: "Kolom papan" });
    await expect(tabs).toBeVisible();
    await expect(tabs.getByRole("tab", { name: /To Do/ })).toHaveAttribute("aria-selected", "true");
    // One column on screen; tap targets are at least 44px.
    await expect(page.locator('[data-testid^="column:"]')).toHaveCount(1);
    for (const tab of await tabs.getByRole("tab").all()) expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
    await input.fill("Kartu ponsel");
    await input.press("Enter");
    await expect(page.getByRole("link", { name: /Kartu ponsel/ })).toBeVisible();
    await expect(tabs.getByRole("tab", { name: /To Do.*1/ })).toBeVisible();

    const menu = page.getByRole("button", { name: /Pindahkan .* ke…/ });
    expect((await menu.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await menu.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await menu.click();
    await page.getByRole("menuitem", { name: /In Progress/ }).click();
    await expect(page.getByRole("link", { name: /Kartu ponsel/ })).toHaveCount(0);
    await expect(tabs.getByRole("tab", { name: /In Progress.*1/ })).toBeVisible();
    await tabs.getByRole("tab", { name: /In Progress/ }).click();
    await expect(page.getByRole("link", { name: /Kartu ponsel/ })).toBeVisible();
  });

  test("swiping the board moves to the next column", async ({ page }) => {
    const key = await newProject(page);
    await page.goto(`/p/${key}?view=board`);
    const tabs = page.getByRole("tablist", { name: "Kolom papan" });
    await expect(tabs.getByRole("tab", { name: /To Do/ })).toHaveAttribute("aria-selected", "true");

    const panel = page.getByRole("tabpanel");
    const swipe = async (dx: number) =>
      panel.evaluate(async (el, d) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + 60;
        const mk = (type: string, cx: number) =>
          new TouchEvent(type, {
            bubbles: true,
            cancelable: true,
            touches: type === "touchend" ? [] : [new Touch({ identifier: 1, target: el, clientX: cx, clientY: y })],
            changedTouches: [new Touch({ identifier: 1, target: el, clientX: cx, clientY: y })],
          });
        el.dispatchEvent(mk("touchstart", x));
        el.dispatchEvent(mk("touchmove", x + d / 2));
        el.dispatchEvent(mk("touchend", x + d));
      }, dx);

    await swipe(-120);
    await expect(tabs.getByRole("tab", { name: /In Progress/ })).toHaveAttribute("aria-selected", "true");
    await swipe(120);
    await expect(tabs.getByRole("tab", { name: /To Do/ })).toHaveAttribute("aria-selected", "true");
    await swipe(20); // too short: stays
    await expect(tabs.getByRole("tab", { name: /To Do/ })).toHaveAttribute("aria-selected", "true");
  });

  test("the list is the default on a phone: stacked cards with a working move menu", async ({ page }) => {
    const key = await newProject(page);
    await page.goto(`/p/${key}`);
    const input = page.getByRole("combobox", { name: "Tambah task" });
    await input.fill("Baris ponsel !bug #tinggi");
    await input.press("Enter");
    const card = page.getByRole("listitem").filter({ hasText: "Baris ponsel" });
    // Everything a row shows on a desktop is on the card: type, priority, status, key.
    await expect(card).toContainText("Bug");
    await expect(card).toContainText("Tinggi");
    await expect(card).toContainText("To Do");
    await expect(card).toContainText(`${key}-1`);
    await expect(page.getByRole("table")).toHaveCount(0);
    await card.getByRole("button", { name: /Pindahkan .* ke…/ }).click();
    await page.getByRole("menuitem", { name: /In Progress/ }).click();
    await expect(card).toContainText("In Progress");
    await expectNoPageOverflow(page);
  });
});

test.describe("page width", () => {
  for (const width of [390, 1440]) {
    for (const view of ["board", "list"]) {
      test(`${view} at ${width}px never scrolls the page sideways`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const { key, id: pid } = await newProjectWithId(page);
        const todo = statusNamed(await snapshot(page.request, pid), "To Do").id;
        for (const t of ["Satu", "Dua", "Tiga"]) await createItem(page.request, pid, t, todo);
        await page.goto(`/p/${key}?view=${view}`);
        await expect(page.getByRole("link", { name: /Satu/ })).toBeVisible();
        await expectNoPageOverflow(page);
      });
    }
  }
});

test("drag to the far-right column at 1440px: the board autoscrolls, the page does not", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { key, id: pid } = await newProjectWithId(page);
  const snap = await snapshot(page.request, pid);
  const item = await createItem(page.request, pid, "Jauh ke kanan", statusNamed(snap, "To Do").id);
  await page.goto(`/p/${key}`);
  await expect(cardIn(page, "To Do", "Jauh ke kanan")).toBeVisible();

  const target = column(page, "Dibatalkan");
  const box = (await target.boundingBox())!;
  expect(box.x + box.width, "the last column starts off screen, so autoscroll is needed").toBeGreaterThan(1440);

  const moved = page.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  await dragWithAutoscroll(page, cardIn(page, "To Do", "Jauh ke kanan"), target);
  expect((await moved).status()).toBe(200);
  const after = await snapshot(page.request, pid);
  expect(after.items.find((i) => i.id === item.id)?.status_id).toBe(statusNamed(after, "Dibatalkan").id);
  await expectNoPageOverflow(page);
  expect(await page.evaluate(() => window.scrollX)).toBe(0);
});

test("the empty project shows one call to action that focuses the To Do quick add", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  await expect(page.getByText("Belum ada task")).toHaveCount(1);
  await expect(page.getByText(/Tekan N/)).toBeVisible();
  // Below the columns: the board stands where it does with tasks.
  const column = (await page.getByRole("combobox", { name: "Tambah task di To Do" }).boundingBox())!;
  expect((await page.getByRole("heading", { name: "Belum ada task" }).boundingBox())!.y).toBeGreaterThan(column.y + column.height);
  await page.getByRole("button", { name: "Tambah task pertama" }).click();
  await expect(page.getByRole("combobox", { name: "Tambah task di To Do" })).toBeFocused();
});

test("a card's move button appears on hover and moves it without dragging", async ({ page }) => {
  const key = await newProject(page);
  await page.goto(`/p/${key}`);
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Lewat menu");
  await input.press("Enter");
  const card = cardIn(page, "To Do", "Lewat menu");
  const btn = page.getByRole("button", { name: /Pindahkan .* ke…/ });
  await expect(btn).toHaveCSS("opacity", "0");
  await card.hover();
  await expect(btn).toHaveCSS("opacity", "1");
  await btn.click();
  await page.getByRole("menuitem", { name: /In Progress/ }).click();
  await expect(cardIn(page, "In Progress", "Lewat menu")).toBeVisible();
});

test.describe("touch tablet", () => {
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });

  test("the move button is visible on a touch tablet", async ({ page }) => {
    const key = await newProject(page);
    await page.goto(`/p/${key}`);
    const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
    await input.fill("Tablet sentuh");
    await input.press("Enter");
    await expect(cardIn(page, "To Do", "Tablet sentuh")).toBeVisible();
    // No hover is emulated here: the button must not hide behind it.
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    await expect(page.getByRole("button", { name: /Pindahkan .* ke…/ })).toHaveCSS("opacity", "1");
  });
});

test("a failed first load offers a retry card", async ({ page }) => {
  const key = await newProject(page);
  await page.route("**/api/projects/*/snapshot", (r) => r.abort());
  await page.goto(`/p/${key}`);
  await expect(page.getByRole("heading", { name: "Task tidak bisa dimuat." })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("alert").filter({ hasText: "Task tidak bisa dimuat." })).toContainText("Periksa koneksi Anda, lalu coba lagi.");
  await expect(page.getByText("Gagal memuat ulang task")).toHaveCount(0);
  await page.unroute("**/api/projects/*/snapshot");
  await page.getByRole("button", { name: "Coba lagi" }).click();
  await expect(page.getByRole("combobox", { name: "Tambah task di To Do" })).toBeVisible({ timeout: 10_000 });
});

// 6815512 (owner's call): every desktop column is w-72 and the board scrolls sideways inside its row,
// so at 1440 only the first columns fit; the page itself never scrolls.
test("1440px: the board fills the viewport, scrolls sideways and per column, the system bar moves nothing, cards stay readable", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { key, id: pid } = await newProjectWithId(page);
  const snap = await snapshot(page.request, pid);
  const long = "Judul yang sangat panjang supaya harus membungkus ke beberapa baris di kolom sempit";
  const post = async (title: string, status: string, extra: object = {}) => {
    const res = await page.request.post(`/api/projects/${pid}/items`, {
      headers: { Origin: ORIGIN },
      data: { title, status_id: statusNamed(snap, status).id, ...extra },
    });
    expect(res.status(), await res.text()).toBe(201);
    return res.json();
  };
  await post(long, "Backlog", { type: "bug", priority: "urgent" });
  for (let i = 1; i <= 20; i++) await post(`Satu ${String(i).padStart(2, "0")}`, "To Do"); // more than a column holds
  await post("Dua", "In Progress");
  await post("Tiga", "In Review");
  const waiting = await post("Empat", "To Do", { requester_email: "pemohon@e2e.test" });
  await moveViaApi(page.request, waiting.id, statusNamed(snap, "Menunggu Konfirmasi").id);
  await page.goto(`/p/${key}`);
  // An open column renders its first 15 cards (T34); the rest come as it is scrolled to its end.
  await expect(cardIn(page, "To Do", "Satu 15")).toBeAttached();
  await expect(cardIn(page, "To Do", "Satu 16")).toHaveCount(0);
  await expect(column(page, "To Do").getByRole("button", { name: "Tampilkan 5 lainnya di To Do" })).toBeAttached();
  await live(page);

  const pageSize = () => page.evaluate(() => ({ h: document.documentElement.scrollHeight, ih: innerHeight, sx: scrollX, sy: scrollY }));
  const noWindowScroll = async (when: string) => {
    const m = await pageSize();
    expect(m.h, `no window scrollbar ${when}`).toBeLessThanOrEqual(m.ih + 1);
    expect([m.sx, m.sy], `the window did not scroll ${when}`).toEqual([0, 0]);
    await expectNoPageOverflow(page);
  };
  await noWindowScroll("on load");

  // Readable: the long title wraps, chips stay inside the card, the urgent chip has text and no emoji.
  const card = cardIn(page, "Backlog", /Judul yang sangat panjang/);
  await expect(card).toContainText("Mendesak");
  await expect(card).not.toContainText("🔥");
  const overflow = await card.evaluate((el) => [el, ...el.querySelectorAll("*")].filter((n) => n.scrollWidth > (el as HTMLElement).clientWidth + 1).length);
  expect(overflow).toBe(0);

  // A column scrolls its own cards; the window stays put.
  const scroller = column(page, "To Do").locator("[data-card-scroller]");
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight), "To Do overflows its column").toBe(true);
  const sb = (await scroller.boundingBox())!;
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  // Near its end the column shows its next cards by itself; scrolling on reaches the last one.
  await expect(async () => {
    await page.mouse.wheel(0, 5000);
    await expect(cardIn(page, "To Do", "Satu 20")).toBeInViewport({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(column(page, "To Do").getByRole("button", { name: /^Tampilkan \d+ lainnya di /i })).toHaveCount(0);
  await noWindowScroll("after scrolling a column");

  // The row scrolls sideways inside its container to the last column.
  const row = page.locator('[data-testid^="column:"]').first().locator("..");
  const area = (await row.boundingBox())!;
  expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth), "the row is wider than the board area").toBe(true);
  const last = page.locator('[data-testid^="column:"]').last();
  await row.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
  await expect.poll(async () => { const b = (await last.boundingBox())!; return b.x + b.width <= area.x + area.width + 1 && b.x >= area.x; }, { message: "the last column is fully inside the board area" }).toBe(true);
  const waitingCol = column(page, "Menunggu Konfirmasi");
  await waitingCol.scrollIntoViewIfNeeded();
  const col = (await waitingCol.boundingBox())!;
  expect(col.x).toBeGreaterThanOrEqual(area.x - 1);
  expect(col.x + col.width, "Menunggu Konfirmasi can be brought fully into the board area").toBeLessThanOrEqual(area.x + area.width + 1);
  await expect(cardIn(page, "Menunggu Konfirmasi", "Empat")).toBeInViewport();
  await noWindowScroll("after scrolling the row");

  // The desktop system bar (offline shows at once) sits in main's top padding: nothing on the board moves.
  const boxes = async () => ({ row: await row.boundingBox(), col: await waitingCol.boundingBox(), heading: await page.getByRole("heading", { level: 1 }).boundingBox() });
  const before = await boxes();
  await page.context().setOffline(true);
  await expect(sysbar(page)).toBeVisible({ timeout: 1000 });
  const bar = (await sysbar(page).boundingBox())!;
  expect(bar.y + bar.height).toBeLessThanOrEqual(before.heading!.y);
  expect(await boxes()).toEqual(before);
  await noWindowScroll("with the system bar shown");
  await page.context().setOffline(false);
  await expect(sysbar(page)).toBeHidden({ timeout: 2000 });
  await live(page);
});

test.describe("phone extras", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the empty-project button works from another column's tab", async ({ page }) => {
    const key = await newProject(page);
    await page.goto(`/p/${key}?view=board`);
    const tabs = page.getByRole("tablist", { name: "Kolom papan" });
    await tabs.getByRole("tab", { name: /In Progress/ }).click();
    await expect(page.getByRole("combobox", { name: "Tambah task di To Do" })).toHaveCount(0);
    await page.getByRole("button", { name: "Tambah task pertama" }).click();
    await expect(tabs.getByRole("tab", { name: /To Do/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("combobox", { name: "Tambah task di To Do" })).toBeFocused();
  });

  test("the phone list can be sorted with a select", async ({ page }) => {
    const { key, id: pid } = await newProjectWithId(page);
    const todo = statusNamed(await snapshot(page.request, pid), "To Do").id;
    for (const t of ["Bravo", "Alpha", "Charlie"]) await createItem(page.request, pid, t, todo);
    await page.goto(`/p/${key}`);
    const cards = page.getByRole("list", { name: "Daftar task" }).getByRole("listitem");
    await expect(cards).toHaveCount(3);
    await expect(cards.first()).toContainText("Bravo");
    await page.getByLabel("Urutkan").selectOption("title");
    await expect(cards.first()).toContainText("Alpha");
    await page.getByRole("button", { name: /Urutan naik/ }).click();
    await expect(cards.first()).toContainText("Charlie");
  });
});

/** `count` finished cards in one request: a generated Trello export with a single list mapped to Done. */
async function importDone(page: Page, projectId: string, count: number): Promise<void> {
  const snap = await snapshot(page.request, projectId);
  const board = {
    id: "b1",
    name: "Papan panjang",
    labels: [],
    members: [],
    actions: [],
    lists: [{ id: "l_done", name: "Selesai", closed: false, pos: 1 }],
    cards: Array.from({ length: count }, (_, i) => ({
      id: `c${i}`, idList: "l_done", name: `Selesai ${i + 1}`, desc: "", closed: false, pos: i + 1, due: null, idMembers: [], idLabels: [],
    })),
  };
  const res = await page.request.post(`/api/projects/${projectId}/import/trello`, {
    headers: { Origin: ORIGIN },
    data: { board, list_map: { l_done: statusNamed(snap, "Done").id }, member_map: {}, label_mode: "skip", include_archived: false },
  });
  expect(res.ok(), await res.text()).toBe(true);
}

test("a card dropped on a Done column of more than 50 shows there at once, before the server answers", async ({ page }) => {
  await page.setViewportSize(WIDE);
  const { key, id } = await newProjectWithId(page);
  // Created before the Done cards, so by its own updated_at it is the oldest card of all: only the
  // drop's optimistic updated_at stamp (Task 13c) can put it among the latest 50 that Done renders.
  const item = await createItem(page.request, id, "Baru selesai", statusNamed(await snapshot(page.request, id), "To Do").id);
  await importDone(page, id, 60);
  // The optimistic stamp is UTC ("…Z") while an api outside UTC (WIB here and in production) writes
  // "+07:00": the board ranks the stamps as instants (lib/instant.ts), not as strings (Task 14 bug P2).

  await page.goto(`/p/${key}`);
  const done = column(page, "Done");
  await expect(done.getByRole("img", { name: "60 task" })).toBeVisible();
  await expect(done.getByRole("link")).toHaveCount(50);
  await expect(done.getByRole("button", { name: "Tampilkan 10 lainnya di Done" })).toBeVisible();
  await live(page);

  // Hold the move at the network: what Done shows meanwhile is the page's own optimistic state.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let sent = false;
  await page.route("**/api/items/*/move", async (route) => {
    sent = true;
    await held;
    await route.continue();
  });
  const moved = page.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  await dragCard(page, cardIn(page, "To Do", "Baru selesai"), done);
  await expect.poll(() => sent, { message: "the move request left the page" }).toBe(true);
  await expect(cardIn(page, "Done", "Baru selesai")).toBeVisible();
  await expect(done.getByRole("img", { name: "61 task" })).toBeVisible();
  await expect(done.getByRole("link")).toHaveCount(50); // still capped: the oldest Done card made room
  await expect(done.getByRole("button", { name: "Tampilkan 11 lainnya di Done" })).toBeVisible();
  await expect(cardIn(page, "To Do", "Baru selesai")).toHaveCount(0);

  release();
  expect((await moved).status()).toBe(200);
  await expect.poll(async () => (await snapshot(page.request, id)).items.find((i) => i.id === item.id)?.status_id).toBe(statusNamed(await snapshot(page.request, id), "Done").id);
  await page.reload();
  await expect(cardIn(page, "Done", "Baru selesai")).toBeVisible();
  await expect(done.getByRole("link")).toHaveCount(50);
});

test("a long open column renders its first 15 cards; a quick add at its end is rendered too, before and after the server answers", async ({ page }) => {
  await page.setViewportSize(WIDE);
  const { key, id } = await newProjectWithId(page);
  const todo = statusNamed(await snapshot(page.request, id), "To Do").id;
  for (let i = 1; i <= 20; i++) await createItem(page.request, id, `Antre ${String(i).padStart(2, "0")}`, todo);
  await page.goto(`/p/${key}`);
  const col = column(page, "To Do");
  await expect(col.getByRole("img", { name: "20 task" })).toBeVisible(); // the header counts every card
  await expect(col.getByRole("link")).toHaveCount(15);
  await expect(col.getByRole("button", { name: "Tampilkan 5 lainnya di To Do" })).toBeAttached();
  await live(page);

  // A quick add appends to the end of the column, behind the hidden cards: it is rendered anyway.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route(`**/api/projects/${id}/items`, async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue();
  });
  const input = page.getByRole("combobox", { name: "Tambah task di To Do" });
  await input.fill("Paling baru");
  await input.press("Enter");
  // Optimistic (the server has not answered): the temp card is not a link yet.
  await expect(col.locator('[aria-busy="true"]').getByText("Paling baru")).toBeAttached();
  const created = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${id}/items`) && r.request().method() === "POST");
  release();
  expect((await created).status()).toBe(201);
  await expect(col.getByRole("img", { name: "21 task" })).toBeVisible();
  await expect(cardIn(page, "To Do", "Paling baru")).toBeAttached();
  await expect(cardIn(page, "To Do", "Antre 16")).toHaveCount(0); // only the new card is added, not the ones before it
});

test("a card dragged into an open column of more than 15 lands where it was dropped and is rendered there", async ({ page }) => {
  await page.setViewportSize(WIDE);
  const { key, id } = await newProjectWithId(page);
  const snap = await snapshot(page.request, id);
  const todo = statusNamed(snap, "To Do").id;
  for (let i = 1; i <= 20; i++) await createItem(page.request, id, `Antre ${String(i).padStart(2, "0")}`, todo);
  await createItem(page.request, id, "Pindahan", statusNamed(snap, "In Progress").id);
  await page.goto(`/p/${key}`);
  const col = column(page, "To Do");
  await expect(col.getByRole("link")).toHaveCount(15);
  await live(page);

  const moved = page.waitForResponse((r) => /\/api\/items\/[^/]+\/move$/.test(r.url()) && r.request().method() === "POST");
  // A card in view (the column scrolls inside; one scrolled out of it is not a target).
  await dragCard(page, cardIn(page, "In Progress", "Pindahan"), cardIn(page, "To Do", "Antre 03"));
  expect((await moved).status()).toBe(200);
  await expect(cardIn(page, "To Do", "Pindahan")).toBeVisible();

  // The server's order and the rendered order agree: the card sits next to "Antre 03", where it was dropped.
  const items = (await snapshot(page.request, id)).items
    .filter((i) => i.status_id === todo)
    .sort((a, b) => (a.sort_key < b.sort_key ? -1 : a.sort_key > b.sort_key ? 1 : a.id < b.id ? -1 : 1));
  const order = items.map((i) => i.title);
  const at = order.indexOf("Pindahan");
  expect([order[at - 1], order[at + 1]]).toContain("Antre 03");
  expect(at).toBeLessThan(15);
  const shown = await col.locator("[data-item-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-item-id")));
  expect(shown).toEqual(items.slice(0, shown.length).map((i) => i.id));
  expect(shown).toContain(items[at].id);
});

test("a long Done column shows its latest 50 cards; the List view pages by 100", async ({ page }) => {
  const { key, id } = await newProjectWithId(page);
  await importDone(page, id, 120);

  await page.setViewportSize(WIDE);
  await page.goto(`/p/${key}`);
  const done = column(page, "Done");
  await expect(done.getByRole("img", { name: "120 task" })).toBeVisible(); // the header counts every card
  await expect(done.getByRole("link")).toHaveCount(50);
  await done.getByRole("button", { name: "Tampilkan 50 lainnya di Done" }).click();
  await expect(done.getByRole("link")).toHaveCount(100);
  await done.getByRole("button", { name: "Tampilkan 20 lainnya di Done" }).click();
  await expect(done.getByRole("link")).toHaveCount(120);
  await expect(done.getByRole("button", { name: /^Tampilkan \d+ lainnya di /i })).toHaveCount(0);

  await page.goto(`/p/${key}?view=list`);
  const table = page.getByRole("table", { name: "Daftar task" });
  await expect(table.getByRole("row")).toHaveCount(101); // header + 100
  await expect(page.getByText("100 dari 120 task ditampilkan")).toBeVisible();
  await page.getByRole("button", { name: "Tampilkan lebih banyak" }).click();
  await expect(table.getByRole("row")).toHaveCount(121);
  await expect(page.getByRole("button", { name: "Tampilkan lebih banyak" })).toHaveCount(0);
});
