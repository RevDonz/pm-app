import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SharedPageView } from "./SharedPageView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch, ...rest }: { href: string; children: React.ReactNode; prefetch?: boolean }) => {
    void prefetch;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));
// The chunk is loaded by next/dynamic in the app; here it is simply the component.
vi.mock("next/dynamic", async () => {
  const { PageContent } = await import("@/components/pages/PageContent");
  return { default: () => PageContent };
});

const TOKEN = "t".repeat(43);
const doc = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }] }],
});

let host: HTMLDivElement;
let root: Root;
let calls: { url: string; init: RequestInit }[];
let answers: Record<string, { status: number; body: unknown }>;

beforeEach(() => {
  calls = [];
  answers = {
    [`/api/share/${TOKEN}`]: { status: 200, body: { title: "Panduan", content: doc("Isi induk"), subpages: [{ id: "s1", title: "Lampiran" }, { id: "s2", title: "" }] } },
    [`/api/share/${TOKEN}/pages/s1`]: { status: 200, body: { title: "Lampiran", content: doc("Isi lampiran") } },
  };
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const a = answers[url] ?? { status: 404, body: { error: { code: "share_not_found", message: "Halaman tidak tersedia." } } };
    return Promise.resolve(new Response(JSON.stringify(a.body), { status: a.status }));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 10)));
};
async function show(sub: string | null) {
  act(() => root.render(<SharedPageView token={TOKEN} sub={sub} />));
  await settle();
}
const h1 = () => host.querySelector("h1")?.textContent;
const navLinks = () => [...host.querySelectorAll("nav a")].map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("aria-current")]);

test("the shared page, read only, with its sub-pages; only the share api is called", async () => {
  await show(null);
  expect(h1()).toBe("Panduan");
  expect(host.textContent).toContain("Isi induk");
  expect(host.querySelector("[contenteditable], input, textarea, button:not([aria-controls])")).toBeNull(); // only the phone's list button
  const a = host.querySelector('a[href="https://example.com/"]')!;
  expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
  expect(navLinks()).toEqual([
    ["Panduan", `/s/${TOKEN}`, "page"],
    ["Lampiran", `/s/${TOKEN}?p=s1`, null],
    ["Tanpa judul", `/s/${TOKEN}?p=s2`, null],
  ]);
  expect(calls.map((c) => c.url)).toEqual([`/api/share/${TOKEN}`]);

  await show("s1");
  expect(h1()).toBe("Lampiran");
  expect(host.textContent).toContain("Isi lampiran");
  expect(host.textContent).not.toContain("Isi induk");
  expect(navLinks()[1]).toEqual(["Lampiran", `/s/${TOKEN}?p=s1`, "page"]);
  expect(calls.every((c) => c.url.startsWith(`/api/share/${TOKEN}`))).toBe(true);
});

test("a dead link says only that; a link that dies while reading takes the page away", async () => {
  await show(null);
  answers = {};
  await show("s1");
  expect(h1()).toBe("Halaman tidak tersedia.");
  expect(host.textContent).not.toContain("Isi induk");
  expect(host.querySelector("nav")).toBeNull();
});

test("a sub-page that is gone keeps the way back", async () => {
  await show("s9");
  expect(h1()).toBe("Sub-halaman tidak tersedia.");
  expect(host.textContent).toContain("Sub-halaman ini sudah dihapus atau dipindahkan.");
  expect(host.textContent).not.toContain("Tautan ini sudah dimatikan");
  expect(host.querySelector(`a[href="/s/${TOKEN}"]`)).not.toBeNull();
});

test("a failed load can be tried again", async () => {
  const good = answers;
  answers = { [`/api/share/${TOKEN}`]: { status: 429, body: { error: { code: "rate_limited", message: "Terlalu banyak percobaan" } } } };
  await show(null);
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Halaman tidak bisa dimuat.");
  answers = good;
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Coba lagi")!.click());
  await settle();
  expect(h1()).toBe("Panduan");
});

test("a busy server is said kindly, and trying again shows the page", async () => {
  const good = answers;
  answers = { [`/api/share/${TOKEN}`]: { status: 503, body: { error: { code: "share_busy", message: "Halaman sedang ramai dibuka. Coba lagi sebentar lagi." } } } };
  await show(null);
  const alert = host.querySelector("[role=alert]")!;
  expect(alert.textContent).toContain("Halaman sedang ramai dibuka.");
  expect(alert.textContent).toContain("Tautannya masih berlaku. Coba lagi sebentar lagi.");
  answers = good;
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Coba lagi")!.click());
  await settle();
  expect(h1()).toBe("Panduan");
});

test("a sub-page shared by itself has no way to anything else", async () => {
  answers = { [`/api/share/${TOKEN}`]: { status: 200, body: { title: "Lampiran", content: doc("Isi lampiran"), subpages: [] } } };
  await show(null);
  expect(h1()).toBe("Lampiran");
  expect(host.querySelector("nav")).toBeNull();
  expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://example.com/"]); // only the author's own link
});

test("phones: the list of sub-pages is folded away, and choosing one folds it again", async () => {
  await show(null);
  const toggle = () => host.querySelector<HTMLButtonElement>("nav button")!;
  const list = () => host.querySelector("nav ul")!;
  expect(toggle().textContent).toBe("Daftar halaman (3)");
  expect(toggle().className).toContain("md:hidden");
  expect(toggle().getAttribute("aria-controls")).toBe(list().id);
  const folded = () => [toggle().getAttribute("aria-expanded"), list().classList.contains("max-md:hidden")];
  expect(folded()).toEqual(["false", true]);
  act(() => toggle().click());
  expect(folded()).toEqual(["true", false]);
  const link = host.querySelector<HTMLAnchorElement>("nav a[href$='p=s1']")!;
  link.addEventListener("click", (e) => e.preventDefault()); // jsdom does not navigate
  act(() => link.click());
  expect(folded()).toEqual(["false", true]);
  await show("s1");
  expect(folded()).toEqual(["false", true]);
  expect(h1()).toBe("Lampiran");
});
