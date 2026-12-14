import { expect, test as base, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ADMIN_STATE_FILE,
  afterEachCollabUp,
  createMember,
  createPage,
  createProject,
  editorLines,
  ensureApiUp,
  expectSaved,
  holdApi,
  killApi,
  killCollab,
  markerText,
  openEditor,
  ORIGIN,
  pageBox,
  releaseApi,
  storedLines,
  typeMarkers,
  waitForNewApi,
  waitForNewCollab,
  type E2EUser,
  type StorageState,
  type TestProject,
} from "./helpers";
import { openYClient, typeParagraph } from "./yclient";

// Spec §8 criterion 1: two browsers lose no character while collab or the api restarts under their hands.
// A (the admin) and B (a member) each type on a line of their own, so what is expected is exact: every
// marker once, in order.

const MARKERS = 300;
const COLLAB_LOG = path.resolve(__dirname, "../../.e2e-collab.log");

let adminState: StorageState;
let member: E2EUser;

interface Two {
  a: Page;
  b: Page;
  errors: string[];
}

async function open(browser: Browser, state: StorageState, errors: string[]) {
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: state, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  // Not the console: a browser logs every connection the restart cuts.
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page };
}

const test = base.extend<{ two: Two; project: TestProject }>({
  project: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
    await provide(await createProject(ctx.request, "R"));
    await ctx.close();
  },
  two: async ({ browser }, provide) => {
    const errors: string[] = [];
    const a = await open(browser, adminState, errors);
    const b = await open(browser, member.state, errors);
    await provide({ a: a.page, b: b.page, errors });
    await a.ctx.close();
    await b.ctx.close();
  },
});

test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Ketik");
});

test.afterEach(async () => {
  releaseApi();
  await ensureApiUp();
  await afterEachCollabUp();
});

declare global {
  interface Window {
    __chip?: { t: number; kind: string }[];
    __keys?: number[];
    __seen?: number[];
  }
}

/** Records every change of the status chip and the time of every key, in the page's own clock. */
async function record(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__chip = [];
    window.__keys = [];
    let last: string | null = null;
    const read = () => {
      const kind = document.querySelector("[data-editor-status]")?.getAttribute("data-editor-status") ?? "";
      if (kind !== last) window.__chip!.push({ t: Date.now(), kind: (last = kind) });
    };
    read();
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-editor-status"] });
    window.addEventListener("keydown", () => window.__keys!.push(Date.now()), true);
  });
}
const chipOf = (page: Page) => page.evaluate(() => window.__chip!);
const keysOf = (page: Page) => page.evaluate(() => window.__keys!);

/** One page with a line "A: " and a line "B: ", both editors open, each caret at the end of its own line. */
async function twoLines({ a, b }: Two, project: TestProject): Promise<string> {
  const pageId = await createPage(a.request, project.id, "Notulen");
  await openEditor(a, project.key, pageId);
  await openEditor(b, project.key, pageId);
  await pageBox(a).click();
  await a.keyboard.type("A: ");
  await a.keyboard.press("Enter");
  await a.keyboard.type("B: ");
  await expect.poll(() => editorLines(b)).toEqual(["A: ", "B: "]);
  await pageBox(a).locator("p").first().click();
  await a.keyboard.press("End");
  await pageBox(b).locator("p").nth(1).click();
  await b.keyboard.press("End");
  for (const p of [a, b]) await record(p);
  return pageId;
}

const typeBoth = ({ a, b }: Two) => Promise.all([typeMarkers(a, "a", MARKERS, 20), typeMarkers(b, "b", MARKERS, 20)]);
/** Well into the typing, with most of it still to come. */
const midTyping = (p: Page) => expect.poll(async () => (await editorLines(p))[0], { timeout: 60_000, intervals: [100] }).toContain("a0060 ");
const EXPECTED = [`A: ${markerText("a", MARKERS)}`, `B: ${markerText("b", MARKERS)}`];

/** After "Tersimpan": both editors and the api hold every marker, once each, in order. */
async function expectNothingLost({ a, b, errors }: Two, pageId: string): Promise<void> {
  await expectSaved(a, 60_000);
  await expectSaved(b, 60_000);
  await expect.poll(() => editorLines(a), { timeout: 20_000 }).toEqual(EXPECTED);
  await expect.poll(() => editorLines(b), { timeout: 20_000 }).toEqual(EXPECTED);
  await expect.poll(() => storedLines(a.request, pageId), { timeout: 30_000 }).toEqual(EXPECTED);
  expect(errors).toEqual([]);
}

async function collabRestartMidTyping(two: Two, project: TestProject, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  const pageId = await twoLines(two, project);
  const typing = typeBoth(two);
  await midTyping(two.a);
  const killedAt = Date.now();
  const old = killCollab(signal);
  await waitForNewCollab(old);
  await typing;

  for (const [who, p] of [
    ["A", two.a],
    ["B", two.b],
  ] as const) {
    const chip = await chipOf(p);
    const down = chip.find((c) => c.t >= killedAt && c.kind === "reconnecting");
    expect(down, `${who} showed "Menyambung ulang…": ${JSON.stringify(chip)}`).toBeDefined();
    const back = chip.find((c) => c.t > down!.t && (c.kind === "saving" || c.kind === "saved"));
    expect(back, `${who} came back: ${JSON.stringify(chip)}`).toBeDefined();
    const ms = back!.t - killedAt;
    test.info().annotations.push({ type: `reconnect ${signal} ${who}`, description: `${ms} ms` });
    console.log(`reconnect after ${signal}, ${who}: ${ms} ms (down for ${back!.t - down!.t} ms)`);
    expect(ms, `${who}: reconnect after ${signal}`).toBeLessThanOrEqual(5_000);
    const during = (await keysOf(p)).filter((t) => t > down!.t && t < back!.t).length;
    expect(during, `${who} went on typing while disconnected`).toBeGreaterThan(0);
  }
  await expectNothingLost(two, pageId);
}

test("SIGTERM collab mid-typing: A and B keep typing while 'Menyambung ulang…' shows, are back within 5 s and lose nothing", async ({ two, project }) => {
  await collabRestartMidTyping(two, project, "SIGTERM");
});

test("SIGKILL collab mid-typing: the same", async ({ two, project }) => {
  await collabRestartMidTyping(two, project, "SIGKILL");
});

const storeFailures = () => (readFileSync(COLLAB_LOG, "utf8").match(/collab store (failed|will be retried)/g) ?? []).length;

test("the api is away for ~15 s while both type: nothing is lost, 'Tersimpan' is not claimed meanwhile, and a third browser reads the same", async ({ two, project, browser }) => {
  const pageId = await twoLines(two, project);
  const typing = typeBoth(two);
  await midTyping(two.a);
  const before = storeFailures();
  holdApi();
  const downAt = Date.now();
  const old = killApi();
  // The outage ends on what it is for: at least 15 s, with two saves that did not get through.
  await expect
    .poll(() => Date.now() - downAt >= 15_000 && storeFailures() - before >= 2, { message: "15 s without an api and two failed saves", timeout: 45_000, intervals: [500] })
    .toBe(true);
  const upAt = Date.now();
  releaseApi();
  await waitForNewApi(old);
  await typing;

  for (const p of [two.a, two.b]) {
    // 2 s of grace for a save that was answered just before the api stopped.
    const claimed = (await chipOf(p)).filter((c) => c.kind === "saved" && c.t > downAt + 2_000 && c.t < upAt);
    expect(claimed, "no 'Tersimpan' while nothing can be stored").toEqual([]);
  }
  await expectNothingLost(two, pageId);

  const c = await open(browser, adminState, two.errors);
  try {
    await openEditor(c.page, project.key, pageId);
    await expect.poll(() => editorLines(c.page)).toEqual(EXPECTED);
  } finally {
    await c.ctx.close();
  }
});

test("typing latency from A to B: p95 is reported and stays under 1000 ms", async ({ two, project }) => {
  const { a, b } = two;
  const count = 100;
  const pageId = await twoLines(two, project);
  await b.evaluate((n) => {
    window.__seen = [];
    const box = document.querySelector('[aria-label="Isi halaman"]')!;
    let next = 1;
    const look = () => {
      const text = box.textContent ?? "";
      while (next <= n && text.includes(`a${String(next).padStart(4, "0")} `)) {
        window.__seen!.push(Date.now());
        next++;
      }
    };
    new MutationObserver(look).observe(box, { subtree: true, childList: true, characterData: true });
  }, count);
  // When the last key of each marker (its space) was pressed.
  await a.evaluate(() => {
    window.__seen = [];
    window.addEventListener("keydown", (e) => e.key === " " && window.__seen!.push(Date.now()), true);
  });
  await typeMarkers(a, "a", count, 20);
  await expect.poll(() => b.evaluate(() => window.__seen!.length), { timeout: 20_000 }).toBe(count);
  const sent = await a.evaluate(() => window.__seen!);
  const got = await b.evaluate(() => window.__seen!);
  expect(sent).toHaveLength(count);
  const took = got.map((t, i) => t - sent[i]).sort((x, y) => x - y);
  const at = (q: number) => took[Math.ceil(q * took.length) - 1];
  const report = `p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, max ${took.at(-1)} ms (target p95 300 ms)`;
  test.info().annotations.push({ type: "typing latency A to B", description: report });
  console.log(`typing latency A to B: ${report}`);
  expect(at(0.95)).toBeLessThanOrEqual(1_000);
  await expectSaved(a);
  expect((await storedLines(a.request, pageId))[0]).toBe(`A: ${markerText("a", count)}`);
});

test("opening a 50 KB page: the time until the editor is ready is reported", async ({ two, project }) => {
  const { a } = two;
  const bigId = await createPage(a.request, project.id, "Besar");
  await createPage(a.request, project.id, "Kecil");
  const paragraphs = Array.from({ length: 100 }, (_, i) => `${String(i + 1).padStart(3, "0")} ${"isi halaman panjang ".repeat(26)}`.slice(0, 512));
  const client = await openYClient(a.request, bigId);
  try {
    await client.synced();
    client.doc.transact(() => paragraphs.forEach((t) => typeParagraph(client.doc, t)));
    await expect.poll(async () => (await storedLines(a.request, bigId)).length, { timeout: 30_000 }).toBe(paragraphs.length);
  } finally {
    client.close();
  }

  const ready = async () => {
    await expect(a.locator('[data-page-editor="write"]')).toBeVisible({ timeout: 30_000 });
    await expect(pageBox(a).locator("p")).toHaveCount(paragraphs.length, { timeout: 30_000 });
  };
  let start = Date.now();
  await a.goto(`/p/${project.key}/pages/${bigId}`);
  await ready();
  const full = Date.now() - start;
  // And as somebody opens it from the list, with the app already loaded.
  await a.getByRole("link", { name: "Kecil", exact: true }).click();
  await expect(a.getByRole("heading", { name: "Kecil" })).toBeAttached();
  await expect(pageBox(a)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
  start = Date.now();
  await a.getByRole("link", { name: "Besar", exact: true }).click();
  await ready();
  const inApp = Date.now() - start;
  const report = `from the list ${inApp} ms, full load ${full} ms (dev build; target 1000 ms)`;
  test.info().annotations.push({ type: "open 50 KB page", description: report });
  console.log(`open 50 KB page: ${report}`);
});
