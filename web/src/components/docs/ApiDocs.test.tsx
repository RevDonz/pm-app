import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiDocs } from "./ApiDocs";
import { operationsByTag, type ApiDoc } from "@/lib/openapi";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doc = JSON.parse(readFileSync(path.resolve(__dirname, "../../../../api/internal/openapi/openapi.json"), "utf8")) as ApiDoc;
const ops = [...operationsByTag(doc).values()].flat();

let host: HTMLDivElement;
let root: Root;
let width = 1440;
let status = 200;

/** jsdom has no layout: answer the two queries the page asks from `width`. */
function matchMedia(query: string) {
  const min = /min-width: (\d+)px/.exec(query);
  const max = /max-width: (\d+)px/.exec(query);
  const matches = (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
  return { matches, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
}

beforeEach(() => {
  width = 1440;
  status = 200;
  window.matchMedia = matchMedia;
  Element.prototype.scrollIntoView = () => {};
  window.history.replaceState(null, "", "/docs/api");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(status === 200 ? doc : { error: { code: "forbidden", message: "x" } }), { status, headers: { "Content-Type": "application/json" } }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ApiDocs />
      </QueryClientProvider>,
    );
  });
  await act(async () => new Promise((r) => setTimeout(r, 20)));
}

const click = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
const link = (id: string) => host.querySelector(`nav a[href="#${id}"]`)!;
const heading = () => host.querySelector("h2#docs-judul")?.textContent;

test("every endpoint is listed and opens its detail; the anchor follows", async () => {
  await mount();
  for (const op of ops) {
    await click(link(op.id));
    expect(window.location.hash).toBe(`#${op.id}`);
    expect(heading()).toBe(op.summary);
    expect(host.textContent).toContain(op.path);
    expect(host.textContent).toContain("Authorization: Bearer pm_…");
  }
});

test("#webhook opens the guide: the three verification examples, a table, the schemas", async () => {
  window.history.replaceState(null, "", "/docs/api#webhook");
  await mount();
  expect(heading()).toBe("Webhook");
  expect(host.querySelector("#webhook")).not.toBeNull();
  for (const code of ["func verify(", "function verify(", "def verify("]) expect(host.textContent).toContain(code);
  expect(host.querySelectorAll("table").length).toBe(5); // header, receiving, delivery, events, never sent
  expect(host.textContent).not.toContain("**");
  expect(host.textContent).not.toContain("```");
  const item = [...host.querySelectorAll("button")].find((b) => b.textContent === "WebhookItem")!;
  await click(item);
  expect(host.textContent).toContain("has_requester");
});

test("on a phone the list is an accordion and #webhook opens its section", async () => {
  width = 390;
  window.history.replaceState(null, "", "/docs/api#webhook");
  await mount();
  const headers = () => [...host.querySelectorAll("h3 > button")];
  expect(headers()).toHaveLength(ops.length + 1);
  expect(headers().at(-1)!.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain("def verify(");
  await click(headers()[0]);
  expect(headers()[0].getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelectorAll('button[aria-expanded="true"]')).toHaveLength(1);
  expect(host.textContent).not.toContain("def verify(");
  await click(headers()[0]);
  expect(host.querySelectorAll('button[aria-expanded="true"]')).toHaveLength(0);
  expect(window.location.hash).toBe("");
});

test("between the two widths the list is in a drawer that closes on a choice", async () => {
  width = 1024;
  await mount();
  expect(document.querySelector("nav")).toBeNull();
  await click([...host.querySelectorAll("button")].find((b) => b.textContent === "Daftar endpoint")!);
  await click(document.querySelector(`[role="dialog"] a[href="#${ops[0].id}"]`)!);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(heading()).toBe(ops[0].summary);
  expect(document.activeElement?.id).toBe("docs-judul");
});

test("a failed fetch shows LoadFailed", async () => {
  status = 403;
  await mount();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Dokumentasi API tidak bisa dimuat.");
});

test("the start view: both addresses of this server, a way to make a token, one connect recipe at a time", async () => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
  await mount();
  const origin = window.location.origin;
  const byName = (name: string) => [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name || b.textContent === name)!;
  await act(async () => void click(byName("Salin alamat REST API")));
  await act(async () => void click(byName("Salin alamat MCP")));
  expect(copied).toEqual([`${origin}/api`, `${origin}/mcp`]);
  expect(host.querySelector('a[href="/settings?tab=token"]')!.textContent).toContain("Buat token");
  const recipe = () => host.querySelector('[role="tabpanel"]')!.textContent!;
  expect(recipe()).toContain(`claude mcp add --transport http flow ${origin}/mcp`);
  await click(byName("Claude Desktop"));
  expect(recipe()).toContain("mcp-remote");
  expect(recipe()).not.toContain("claude mcp add");
  await click(byName("curl"));
  expect(recipe()).toContain(`curl ${origin}/api/projects`);
  expect(host.textContent).not.toContain("ALAMAT-FLOW");
});
