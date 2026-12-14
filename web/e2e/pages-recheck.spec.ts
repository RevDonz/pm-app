import { expect, test, type APIRequestContext, type Browser, type BrowserContext } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ADMIN_STATE_FILE, createMember, createPage, createProject, linkIn, ORIGIN, type E2EUser, type StorageState } from "./helpers";
import { collabToken, openYClient, paragraphs, typeParagraph, type YClient } from "./yclient";

// The "notifier lost" criterion (spec §8, plan P23): with the api's pushes to collab off, a connection whose
// access has ended is still closed by collab's own re-check, every 60 s. `make e2e-collab-recheck` runs this;
// a plain `make e2e` skips it, as its api pushes.
//
// Raw clients, not the web: the web would end its own screen on the project's events and hide what collab does.

test.skip(process.env.PM_COLLAB_NOTIFY_OFF !== "1", "needs an api with COLLAB_NOTIFY=off: run `make e2e-collab-recheck`");

const H = { Origin: ORIGIN };
const WITHIN = 65_000;
let adminState: StorageState;

test.describe.configure({ timeout: 150_000 });

test.beforeAll(() => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  // Without this line a push closes the connection at once and every test below passes for nothing.
  expect(readFileSync(path.resolve(__dirname, "../../.e2e-api.log"), "utf8")).toContain("COLLAB_NOTIFY=off");
});

interface Scene {
  admin: BrowserContext;
  memberCtx: BrowserContext;
  member: E2EUser;
  memberId: string;
  projectId: string;
  pageId: string;
  /** The member's connection, proven to be in sync with the admin's. */
  theirs: YClient;
  mine: YClient;
}

async function scene(browser: Browser, isPrivate: boolean, run: (s: Scene) => Promise<void>): Promise<void> {
  const member = await createMember(browser, adminState, "Ulang");
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  const memberCtx = await browser.newContext({ baseURL: ORIGIN, storageState: member.state });
  const clients: YClient[] = [];
  const open = async (request: APIRequestContext, pageId: string) => {
    const c = await openYClient(request, pageId);
    clients.push(c);
    await c.synced();
    return c;
  };
  try {
    const memberId: string = (await (await memberCtx.request.get("/api/me")).json()).user.id;
    const project = await createProject(admin.request, "U", { isPrivate });
    if (isPrivate) {
      const added = await admin.request.post(`/api/projects/${project.id}/members`, { headers: H, data: { user_id: memberId } });
      expect(added.status(), await added.text()).toBeLessThan(300);
    }
    const pageId = await createPage(admin.request, project.id, "Terbuka");
    const mine = await open(admin.request, pageId);
    const theirs = await open(memberCtx.request, pageId);
    typeParagraph(theirs.doc, "sebelum akses berakhir");
    await expect.poll(() => paragraphs(mine.doc), { timeout: 5_000 }).toEqual(["sebelum akses berakhir"]);
    await run({ admin, memberCtx, member, memberId, projectId: project.id, pageId, theirs, mine });
  } finally {
    for (const c of clients) c.close();
    await admin.close();
    await memberCtx.close();
  }
}

async function expectCutOff({ theirs, mine }: Scene): Promise<void> {
  const since = Date.now();
  await expect.poll(() => theirs.closes[0]?.code, { message: "the re-check closes the connection", timeout: WITHIN, intervals: [250] }).toBe(4403);
  theirs.close();
  const took = `${Math.round((Date.now() - since) / 1000)} s`;
  test.info().annotations.push({ type: "cut off after", description: took });
  console.log(`re-check closed the connection after ${took}`);
  // The one who may stay, stays.
  expect(mine.closes).toEqual([]);
}

test("without pushes: removal from the private project closes the connection within 65 s", async ({ browser }) => {
  await scene(browser, true, async (s) => {
    const res = await s.admin.request.delete(`/api/projects/${s.projectId}/members/${s.memberId}`, { headers: H });
    expect(res.status(), await res.text()).toBeLessThan(300);
    await expectCutOff(s);
    await expect(collabToken(s.memberCtx.request, s.pageId)).rejects.toThrow("404");
  });
});

test("without pushes: logout in another tab of the same session closes it within 65 s", async ({ browser }) => {
  await scene(browser, false, async (s) => {
    const otherTab = await browser.newContext({ baseURL: ORIGIN, storageState: s.member.state });
    try {
      const res = await otherTab.request.post("/api/auth/logout", { headers: H });
      expect(res.status(), await res.text()).toBeLessThan(300);
    } finally {
      await otherTab.close();
    }
    await expectCutOff(s);
    await expect(collabToken(s.memberCtx.request, s.pageId)).rejects.toThrow("401");
  });
});

test("without pushes: a password reset closes it within 65 s", async ({ browser }) => {
  await scene(browser, false, async (s) => {
    const anon = await browser.newContext({ baseURL: ORIGIN });
    try {
      const asked = await anon.request.post("/api/auth/password-reset", { headers: H, data: { email: s.member.email } });
      expect(asked.status(), await asked.text()).toBeLessThan(300);
      let token = "";
      await expect
        .poll(async () => (token = await linkIn(s.member.email, /\/reset-password\/([A-Za-z0-9_-]+)/)), { message: "reset mail", timeout: 30_000 })
        .not.toBe("");
      const res = await anon.request.post(`/api/auth/password-reset/${token}`, { headers: H, data: { password: "rahasia456" } });
      expect(res.status(), await res.text()).toBeLessThan(300);
    } finally {
      await anon.close();
    }
    await expectCutOff(s);
    await expect(collabToken(s.memberCtx.request, s.pageId)).rejects.toThrow("401");
  });
});
