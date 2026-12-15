import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { StakeholderSettings } from "./StakeholderSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let sent: unknown[] = [];
let refuse: number[] = [];
const listed = [{ id: "s1", name: "Sari", email: "sari@kantor.id" }];

beforeEach(() => {
  sent = [];
  refuse = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = url.endsWith("/import") ? (sent.push(JSON.parse(init.body as string)), { added: 1, existing: 0, invalid: refuse }) : listed;
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const later = () => act(async () => new Promise((r) => setTimeout(r, 20)));
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;

const dialog = () => document.querySelector('[role="dialog"]')!.textContent!;

async function openImport(text: string) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StakeholderSettings />
      </QueryClientProvider>,
    );
  });
  await later();
  act(() => button("Impor").click());
  await later();
  const area = document.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("import: the preview says what will happen, and only new people are sent", async () => {
  await openImport("Sari,sari@kantor.id\nBudi\tbudi@kantor.id\nrusak");
  expect(dialog()).toContain("1 siap diimpor · 1 sudah ada · 1 tidak valid");
  expect(dialog()).toContain("baris 3");
  await act(async () => button("Impor 1").click());
  await later();
  expect(sent).toEqual([{ rows: [{ name: "Budi", email: "budi@kantor.id" }] }]);
  expect(dialog()).toContain("1 stakeholder ditambahkan.");
});

test("a line the api refuses is named by its line in the text, and the text stays to be fixed", async () => {
  refuse = [2];
  await openImport("Budi,budi@kantor.id\nTitik,a..b@kantor.id");
  await act(async () => button("Impor 2").click());
  await later();
  expect(dialog()).toContain("Ditolak: baris 2.");
  expect(document.querySelector("textarea")!.value).toContain("a..b@kantor.id");
});
