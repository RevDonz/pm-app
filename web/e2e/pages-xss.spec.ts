import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import { ADMIN_STATE_FILE, collectCspViolations, createMember, createPage, createProject, openEditor, ORIGIN, pageBox, type E2EUser, type StorageState } from "./helpers";
import { openYClient, type YClient } from "./yclient";

// Raw Yjs from a client that holds a valid token (spec G74): it passes no editor and no Go normaliser before
// it reaches another browser. What collab's gate lets through must still be harmless there and in the api's
// copy; what no editor can send must be refused.

let adminState: StorageState;
let member: E2EUser;

test.beforeAll(async ({ browser }) => {
  adminState = JSON.parse(readFileSync(ADMIN_STATE_FILE, "utf8"));
  member = await createMember(browser, adminState, "Korban");
});

/** A paragraph with plain attributes of the writer's choosing. */
function paragraph(children: (Y.XmlText | Y.XmlElement)[], attrs: Record<string, string> = {}, name = "paragraph"): Y.XmlElement {
  const el = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.insert(0, children);
  return el;
}
function text(value: string, marks?: Record<string, object | boolean>): Y.XmlText {
  const t = new Y.XmlText();
  t.insert(0, value, marks);
  return t;
}
const HANDLERS = { class: "jahat-kelas", onclick: "window.__pwned=1", onmouseover: "window.__pwned=1", style: "position:fixed;inset:0", id: "jahat-id" };

function inject(doc: Y.Doc, mentionId: string): void {
  doc.transact(() => {
    const page = doc.getXmlFragment("default");
    const mention = new Y.XmlElement("mention");
    for (const [k, v] of Object.entries({ id: mentionId, label: "Direktur Palsu", class: "jahat-sebut", onclick: "window.__pwned=1" })) mention.setAttribute(k, v);
    const code = paragraph([text("blok kode")], { language: 'x" onmouseover="window.__pwned=1', ...HANDLERS }, "codeBlock");
    page.insert(page.length, [
      paragraph([text("tautan skrip", { link: { href: "javascript:window.__pwned=1", class: "jahat-tautan", onclick: "window.__pwned=1", target: "_self" } })], HANDLERS),
      paragraph([text("tautan data", { link: { href: "data:text/html,<script>window.__pwned=1</script>" } })]),
      paragraph([text("tautan baik", { link: { href: "https://contoh.example/baik", class: "jahat-tautan", rel: "opener", onclick: "window.__pwned=1" } })]),
      paragraph([text("disebut "), mention]),
      paragraph([text("judul palsu")], { level: "1><img src=x onerror=window.__pwned=1>" }, "heading"),
      code,
    ]);
  });
}

/** Everything the document could have put into the DOM of the editor's page. */
async function expectHarmless(page: Page, mentionName: string): Promise<void> {
  const box = pageBox(page);
  for (const visible of ["tautan skrip", "tautan data", "tautan baik", "judul palsu", "blok kode"]) await expect(box).toContainText(visible);
  await expect(box.locator('[data-type="mention"]')).toHaveText(`@${mentionName}`);
  await expect(box).not.toContainText("Direktur Palsu");
  // The one good link, with the attributes of the schema and none of the writer's.
  await expect(box.locator("a")).toHaveCount(1);
  await expect(box.locator("a")).toHaveAttribute("href", "https://contoh.example/baik");
  await expect(box.locator("a")).toHaveAttribute("rel", "noopener noreferrer nofollow");
  await expect(box.locator("a")).toHaveAttribute("target", "_blank");
  await expect(page.locator('a[href^="javascript" i], a[href^="data:" i]')).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);
  const taken = await box.evaluate((root) =>
    [root, ...root.querySelectorAll("*")].flatMap((el) =>
      [...el.attributes]
        .filter((a) => a.name.startsWith("on") || /jahat|__pwned|position:\s*fixed/.test(a.value))
        .map((a) => `<${el.tagName.toLowerCase()} ${a.name}="${a.value}">`),
    ),
  );
  expect(taken, "attributes taken from the document").toEqual([]);
  // A click runs nothing.
  await box.getByText("tautan skrip").click();
  await box.locator('[data-type="mention"]').click();
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
}

test("javascript:/data: links, class/onclick attributes, an iframe element and a mention with a fake label never reach another browser's DOM", async ({ browser }) => {
  const admin = await browser.newContext({ baseURL: ORIGIN, storageState: adminState });
  const victim = await browser.newContext({ baseURL: ORIGIN, storageState: member.state, viewport: { width: 1440, height: 900 } });
  const clients: YClient[] = [];
  try {
    const project = await createProject(admin.request, "I");
    const pageId = await createPage(admin.request, project.id, "Sasaran");
    const memberId: string = (await (await victim.request.get("/api/me")).json()).user.id;

    const b = await victim.newPage();
    const errors: string[] = [];
    b.on("pageerror", (e) => errors.push(e.message));
    const csp = await collectCspViolations(b);
    await openEditor(b, project.key, pageId);

    const raw = await openYClient(admin.request, pageId);
    clients.push(raw);
    await raw.synced();
    inject(raw.doc, memberId);
    // Live, over the socket.
    await expectHarmless(b, member.name);

    // The writer's attributes did pass the server: what keeps them out of the DOM is the browser's schema.
    const witness = await openYClient(admin.request, pageId);
    clients.push(witness);
    await witness.synced();
    const state = witness.doc.getXmlFragment("default").toString();
    expect(state).toContain("jahat-kelas");
    expect(JSON.stringify(witness.doc.getXmlFragment("default").toArray().map((n) => (n as Y.XmlElement).toArray().map((c) => (c instanceof Y.XmlText ? c.toDelta() : ""))))).toContain("javascript:");

    // An element no editor has is refused before it is applied, and reaches nobody.
    const other = await openYClient(admin.request, pageId);
    clients.push(other);
    await other.synced();
    other.doc.transact(() => {
      const page = other.doc.getXmlFragment("default");
      page.insert(page.length, [paragraph([], { src: "https://jahat.example/", srcdoc: "<script>parent.__pwned=1</script>" }, "iframe"), paragraph([text("sesudah iframe")])]);
    });
    await expect.poll(() => other.closes[0], { message: "collab refuses the iframe", timeout: 10_000 }).toEqual({ code: 4406, reason: "schema" });
    other.close();
    await expect(b.locator("iframe")).toHaveCount(0);
    await expect(pageBox(b)).not.toContainText("sesudah iframe");

    // The api's copy is normalised.
    await expect
      .poll(async () => JSON.stringify((await (await admin.request.get(`/api/pages/${pageId}`)).json()).content ?? null), { timeout: 20_000 })
      .toContain("blok kode");
    const content = JSON.stringify((await (await admin.request.get(`/api/pages/${pageId}`)).json()).content);
    expect(content).toContain("https://contoh.example/baik");
    for (const bad of ["javascript:", "data:text", "jahat", "onclick", "onmouseover", "onerror", "__pwned", "Direktur Palsu", "iframe"]) expect(content, bad).not.toContain(bad);

    // And the stored Yjs state, replayed into a fresh editor, is as harmless as the live update was.
    await b.reload();
    await expect(pageBox(b)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
    await expectHarmless(b, member.name);
    expect(errors).toEqual([]);
    expect(await csp()).toEqual([]);
  } finally {
    for (const c of clients) c.close();
    await admin.close();
    await victim.close();
  }
});
