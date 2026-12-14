import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Browser } from "@playwright/test";
import { ADMIN_STATE_FILE, ORIGIN, afterEachCollabUp, createMember, killCollab, waitForNewCollab, type StorageState } from "./helpers";
import { collabToken, openYClient, openYClientRaw, paragraphs, typeParagraph, type YClient } from "./yclient";

// The api and the collab server against each other (spec §5.6.3, §5.6.4,
// §5.6.7): raw Yjs clients, the HTTP API, and no page of the web. Both
// programs run for real (`make e2e` starts them); only the editor is missing.
test.use({ storageState: ADMIN_STATE_FILE });

const H = { Origin: ORIGIN };

let clients: YClient[] = [];
/** Unarchived again after the test: the other specs count the archived projects. */
let archived: string | null = null;
test.afterEach(async ({ request }) => {
  for (const c of clients) c.close();
  clients = [];
  if (archived) await request.post(`/api/projects/${archived}/unarchive`, { headers: H });
  archived = null;
  await afterEachCollabUp();
});

async function open(request: APIRequestContext, pageId: string): Promise<YClient> {
  const c = await openYClient(request, pageId);
  clients.push(c);
  await c.synced();
  return c;
}

async function newProject(request: APIRequestContext, isPrivate = false): Promise<string> {
  const key = `C${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const res = await request.post("/api/projects", { headers: H, data: { name: `Kontrak ${key}`, key, emoji: "📄", is_private: isPrivate } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).id;
}

async function newPage(request: APIRequestContext, projectId: string, title = "Catatan rapat"): Promise<string> {
  const res = await request.post(`/api/projects/${projectId}/pages`, { headers: H, data: { title } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).page.id;
}

interface PageBody {
  page: { content_rev: number; content_updated_by: string | null };
  content: unknown;
  mode: "write" | "read";
}

async function getPage(request: APIRequestContext, pageId: string): Promise<PageBody> {
  const res = await request.get(`/api/pages/${pageId}`);
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

const doc = (...texts: string[]) => ({
  type: "doc",
  content: texts.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
});

const userId = async (request: APIRequestContext): Promise<string> => (await (await request.get("/api/me")).json()).user.id;

/** The revisions that collab stored. A new page is at 0, and a client that connects with nothing unsaved hears 'saved' for that: no store (T16d). */
const savedRevs = (c: YClient): number[] =>
  c.stateless
    .map((s) => JSON.parse(s) as { type: string; content_rev?: number })
    .filter((m) => m.type === "saved" && m.content_rev! > 0)
    .map((m) => m.content_rev!);

/** The text just typed must reach the api by the way under test, not by the save 2 s after the last change. */
const expectNotSavedYet = (c: YClient) =>
  expect(savedRevs(c), "the debounced save (2 s) came first, so this run proves nothing: is the machine overloaded?").toEqual([]);

/** A member, with the cookies of their own session. */
async function memberRequest(browser: Browser): Promise<{ request: APIRequestContext; id: string; dispose(): Promise<void> }> {
  const user = await createMember(browser, JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8")) as StorageState, "Kolaborator");
  const ctx = await browser.newContext({ baseURL: ORIGIN, storageState: user.state });
  return { request: ctx.request, id: await userId(ctx.request), dispose: () => ctx.close() };
}

test("text typed by a raw Yjs client reaches the api: after 'saved', GET /api/pages/{id} content has the text", async ({ request }) => {
  const page = await newPage(request, await newProject(request));
  expect(await getPage(request, page)).toMatchObject({ page: { content_rev: 0 }, content: null, mode: "write" });

  const a = await open(request, page);
  typeParagraph(a.doc, "Anggaran disetujui");
  await expect.poll(() => savedRevs(a).length, { message: "collab says 'saved'", timeout: 15_000 }).toBeGreaterThan(0);

  const got = await getPage(request, page);
  expect(got.content).toEqual(doc("Anggaran disetujui"));
  expect(got.page.content_rev).toBe(savedRevs(a).at(-1));
  expect(got.page.content_updated_by).toBe(await userId(request));
});

test("a second raw client receives the first client's text", async ({ request }) => {
  const page = await newPage(request, await newProject(request));
  const a = await open(request, page);
  const b = await open(request, page);

  typeParagraph(a.doc, "dari klien pertama");
  await expect.poll(() => paragraphs(b.doc), { timeout: 5_000 }).toEqual(["dari klien pertama"]);
  typeParagraph(b.doc, "dari klien kedua");
  await expect.poll(() => paragraphs(a.doc), { timeout: 5_000 }).toEqual(["dari klien pertama", "dari klien kedua"]);

  // A client that comes later, when nobody has the page open, gets it from the api.
  await expect.poll(async () => (await getPage(request, page)).content, { timeout: 15_000 }).toEqual(doc("dari klien pertama", "dari klien kedua"));
  a.close();
  b.close();
  const c = await open(request, page);
  expect(paragraphs(c.doc)).toEqual(["dari klien pertama", "dari klien kedua"]);
});

test("a token for another page is refused (4401) and a foreign Origin gets no WebSocket", async ({ request }) => {
  const project = await newProject(request);
  const page = await newPage(request, project);
  const other = await newPage(request, project, "Halaman lain");

  const t = await collabToken(request, page);
  const wrongPage = await openYClientRaw(t.token, `page:${other}`);
  expect(wrongPage).toMatchObject({ opened: true, refused: "4401", synced: false });

  const foreign = await openYClientRaw((await collabToken(request, page)).token, `page:${page}`, "https://jahat.example");
  expect(foreign).toMatchObject({ opened: false, httpStatus: 403, synced: false });

  // The same token on its own page works, once.
  const u = await collabToken(request, page);
  expect(await openYClientRaw(u.token, u.document)).toMatchObject({ opened: true, refused: null, synced: true });
  expect(await openYClientRaw(u.token, u.document)).toMatchObject({ refused: "4401", synced: false });
});

test("text typed just before the project is archived is stored, and the client comes back read-only", async ({ request }) => {
  const project = await newProject(request);
  const page = await newPage(request, project);
  const a = await open(request, page);

  typeParagraph(a.doc, "kalimat terakhir");
  const res = await request.post(`/api/projects/${project}/archive`, { headers: H });
  archived = project;
  expect(res.status(), await res.text()).toBe(200);
  // Nothing was stored yet, so what follows is the save after the archive (G24).
  expectNotSavedYet(a);

  await expect.poll(() => a.closes[0]?.code, { message: "the re-check closes the writer", timeout: 5_000 }).toBe(4403);
  await expect.poll(async () => (await getPage(request, page)).content, { timeout: 15_000 }).toEqual(doc("kalimat terakhir"));

  // It reconnects with a new token: read mode, and what it types goes nowhere.
  await expect.poll(() => a.provider.authorizedScope, { timeout: 10_000 }).toBe("readonly");
  const before = await getPage(request, page);
  expect(before.mode).toBe("read");
  const b = await open(request, page);
  typeParagraph(a.doc, "setelah arsip");
  await new Promise((r) => setTimeout(r, 3_000)); // longer than the 2 s debounce
  expect(paragraphs(b.doc)).toEqual(["kalimat terakhir"]);
  expect((await getPage(request, page)).page.content_rev).toBe(before.page.content_rev);
});

test("a removed member and a logged-out session are closed (4403) and their saved tokens are refused", async ({ request, browser }) => {
  const project = await newProject(request, true);
  const page = await newPage(request, project);
  const member = await memberRequest(browser);
  try {
    const added = await request.post(`/api/projects/${project}/members`, { headers: H, data: { user_id: member.id } });
    expect(added.status(), await added.text()).toBeLessThan(300);

    const admin = await open(request, page);
    const m = await open(member.request, page);
    typeParagraph(m.doc, "dari anggota");
    await expect.poll(() => paragraphs(admin.doc), { timeout: 5_000 }).toEqual(["dari anggota"]);
    const spare = await collabToken(member.request, page);

    const removed = await request.delete(`/api/projects/${project}/members/${member.id}`, { headers: H });
    expect(removed.status(), await removed.text()).toBeLessThan(300);
    await expect.poll(() => m.closes[0]?.code, { message: "the member's socket is closed", timeout: 5_000 }).toBe(4403);
    expect(await openYClientRaw(spare.token, spare.document)).toMatchObject({ refused: "4403", closeCode: 4403, synced: false });
    await expect(collabToken(member.request, page)).rejects.toThrow("404");
    // Somebody who may stay, stays.
    expect(admin.closes).toEqual([]);
    m.close();

    // Logout: only that session's connections, on a page the user may still see.
    const open2 = await newPage(request, await newProject(request));
    const s = await open(member.request, open2);
    const spare2 = await collabToken(member.request, open2);
    const out = await member.request.post("/api/auth/logout", { headers: H });
    expect(out.status()).toBeLessThan(300);
    await expect.poll(() => s.closes[0]?.code, { message: "the session's socket is closed", timeout: 5_000 }).toBe(4403);
    expect(await openYClientRaw(spare2.token, spare2.document)).toMatchObject({ refused: "4403", closeCode: 4403, synced: false });
  } finally {
    await member.dispose();
  }
});

test("a deleted page closes its clients with 4410 and who deleted it", async ({ request }) => {
  const page = await newPage(request, await newProject(request));
  const a = await open(request, page);
  const res = await request.delete(`/api/pages/${page}`, { headers: H });
  expect(res.status()).toBe(204);
  await expect.poll(() => a.closes[0], { timeout: 5_000 }).toEqual({ code: 4410, reason: await userId(request) });
});

test("a collab restart (SIGTERM) loses nothing: the unsaved text is stored, the client comes back and goes on", async ({ request }) => {
  const page = await newPage(request, await newProject(request));
  const a = await open(request, page);

  typeParagraph(a.doc, "belum tersimpan");
  // It has left the client (the server acknowledged it), but no save was due yet.
  await expect.poll(() => a.provider.hasUnsyncedChanges, { timeout: 2_000, intervals: [20] }).toBe(false);
  expectNotSavedYet(a);
  const old = killCollab("SIGTERM");
  // Typed while there is no collab server.
  await expect.poll(() => a.closes.length, { timeout: 10_000, intervals: [20] }).toBeGreaterThan(0);
  typeParagraph(a.doc, "saat terputus");
  await waitForNewCollab(old);

  await expect.poll(() => a.provider.synced, { message: "the client is back", timeout: 15_000 }).toBe(true);
  typeParagraph(a.doc, "sesudah tersambung");
  const all = ["belum tersimpan", "saat terputus", "sesudah tersambung"];
  const b = await open(request, page);
  await expect.poll(() => paragraphs(b.doc), { timeout: 5_000 }).toEqual(all);
  await expect.poll(async () => (await getPage(request, page)).content, { timeout: 15_000 }).toEqual(doc(...all));
});

test("a collab restart (SIGTERM) stores the unsaved text even when the client never comes back", async ({ request }) => {
  const page = await newPage(request, await newProject(request));
  const a = await open(request, page);
  typeParagraph(a.doc, "tab lalu ditutup");
  await expect.poll(() => a.provider.hasUnsyncedChanges, { timeout: 2_000, intervals: [20] }).toBe(false);
  expectNotSavedYet(a);
  const old = killCollab("SIGTERM");
  a.close();
  await waitForNewCollab(old);
  expect((await getPage(request, page)).content).toEqual(doc("tab lalu ditutup"));
});
