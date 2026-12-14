import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { buildPageTree, pagesOpenBy } from "@/lib/pages";
import type { Member, PageMeta } from "@/lib/types";
import { overSibling, PageTree, type PageTreeActions, type PageTreeProps } from "./PageTree";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Counts row renders by page id: the menu sits inside every writable row and renders whenever the row does.
const renders = vi.hoisted(() => new Map<string, number>());
vi.mock("./PageRowMenu", async (original) => {
  const real = await original<typeof import("./PageRowMenu")>();
  return {
    PageRowMenu: (p: React.ComponentProps<typeof real.PageRowMenu>) => {
      renders.set(p.page.id, (renders.get(p.page.id) ?? 0) + 1);
      return <real.PageRowMenu {...p} />;
    },
  };
});
vi.mock("next/link", () => ({
  default: ({ href, children, onNavigate, prefetch, ...rest }: { href: string; children: React.ReactNode; onNavigate?: unknown; prefetch?: boolean }) => {
    void onNavigate;
    return (
      <a href={href} data-prefetch={String(prefetch)} {...rest}>
        {children}
      </a>
    );
  },
}));

const NOW = Date.parse("2026-12-12T05:00:00Z");
const page = (id: string, over: Partial<PageMeta> = {}): PageMeta => ({
  id, project_id: "p1", parent_id: null, title: `Halaman ${id}`, sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u2", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null, ...over,
});
const member = (id: string, name: string) => ({ id, name, avatar_color: "#123456" }) as unknown as Member;
const members = new Map([["u-me", member("u-me", "Saya")], ["u2", member("u2", "Budi")], ["u3", member("u3", "Sari")]]);

let host: HTMLDivElement;
let root: Root;
let actions: { [K in keyof PageTreeActions]: ReturnType<typeof vi.fn> };
beforeEach(() => {
  renders.clear();
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  actions = { addSub: vi.fn(), openMove: vi.fn(), shift: vi.fn(), reorder: vi.fn(), remove: vi.fn(), toggle: vi.fn(), navigated: vi.fn() };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const NONE = new Map<string, Member[]>();
const OPEN = new Set<string>();
const ME = { id: "u-me", admin: false };
function render(pages: PageMeta[], over: Partial<PageTreeProps> = {}) {
  act(() =>
    root.render(
      <PageTree
        nodes={buildPageTree(pages)}
        members={members}
        openBy={NONE}
        collapsed={OPEN}
        searching={false}
        selectedId={null}
        base="/p/BIL/pages"
        writable
        me={ME}
        now={NOW}
        actions={actions as unknown as PageTreeActions}
        {...over}
      />,
    ),
  );
}
const row = (id: string) => host.querySelector(`[data-page-row="${id}"]`) as HTMLElement;
const openMenu = (id: string) =>
  act(async () => {
    const t = row(id).querySelector<HTMLElement>("[data-page-menu]")!;
    t.focus();
    t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const item = (name: string) => items().find((i) => i.textContent?.startsWith(name))!;

test("a row links to its page and says when it changed and by whom; a blank title reads 'Tanpa judul'", () => {
  render([page("a"), page("b", { title: "", sort_key: "a1" })], { selectedId: "b" });
  const links = [...host.querySelectorAll("a")];
  expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([["Halaman a", "/p/BIL/pages/a"], ["Tanpa judul", "/p/BIL/pages/b"]]);
  expect(links.map((l) => l.getAttribute("aria-current"))).toEqual([null, "page"]);
  expect(row("a").textContent).toContain("Diubah 2 jam lalu oleh Budi");
  // A list of 1,000 pages must not fetch 1,000 routes.
  expect(links.map((l) => l.dataset.prefetch)).toEqual(["false", "false"]);
});

test("⋯ is a plain button until it is used, then the real menu; closing it gives the focus back", async () => {
  render([page("a")]);
  const plain = row("a").querySelector<HTMLElement>("[data-page-menu]")!;
  expect(plain.id).toBe(""); // Radix gives its trigger an id
  expect([plain.getAttribute("aria-haspopup"), plain.getAttribute("aria-expanded"), plain.getAttribute("aria-label")]).toEqual(["menu", "false", "Aksi lain untuk Halaman a"]);
  // A screen reader's click has no pointer.
  await act(async () => plain.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
  expect(items()).not.toHaveLength(0);
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await act(async () => await new Promise((r) => setTimeout(r, 40)));
  expect(items()).toHaveLength(0);
  expect(document.activeElement).toBe(row("a").querySelector("[data-page-menu]"));
});

test("sub-pages sit in a nested list under their page; collapsing hides them", () => {
  const pages = [page("a"), page("a1", { parent_id: "a" })];
  render(pages);
  const toggle = row("a").querySelector("button[aria-expanded]")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.getAttribute("aria-label")).toBe("Sub-halaman Halaman a");
  expect(host.querySelector(`#${toggle.getAttribute("aria-controls")}`)?.contains(row("a1"))).toBe(true);
  act(() => (toggle as HTMLElement).click());
  expect(actions.toggle).toHaveBeenCalledWith("a");
  render(pages, { collapsed: new Set(["a"]) });
  expect(row("a1")).toBeNull();
  expect(row("a").querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  // Searching shows a match inside a collapsed page.
  render(pages, { collapsed: new Set(["a"]), searching: true });
  expect(row("a1")).not.toBeNull();
});

test("Hapus is disabled with the help text for a member who is neither creator nor admin", async () => {
  render([page("a", { created_by: "u2" })]);
  await openMenu("a");
  const blocked = item("Hapus");
  expect(blocked.getAttribute("aria-disabled")).toBe("true");
  expect(blocked.textContent).toBe("HapusHanya pembuat halaman atau admin yang bisa menghapusnya.");
  act(() => blocked.click());
  expect(actions.remove).not.toHaveBeenCalled();
  expect(items().length).toBeGreaterThan(0); // the menu stays, so the reason can be read
});

test("the creator and an admin can choose Hapus", async () => {
  render([page("a")]);
  await openMenu("a");
  expect(item("Hapus").getAttribute("aria-disabled")).toBeNull();
  act(() => item("Hapus").click());
  expect(actions.remove).toHaveBeenCalledTimes(1);
  render([page("b", { created_by: "u2" })], { me: { id: "u-me", admin: true } });
  await openMenu("b");
  act(() => item("Hapus").click());
  expect(actions.remove).toHaveBeenCalledTimes(2);
});

test("menu: Sub-halaman baru only on a top-level page; ↑/↓ move without drag and wait at the ends", async () => {
  const pages = [page("a"), page("b", { sort_key: "a1" }), page("a1", { parent_id: "a" })];
  render(pages);
  await openMenu("a");
  expect(items().map((i) => i.textContent)).toEqual(["Sub-halaman baru", "Pindahkan ke…", "Naikkan", "Turunkan", "Hapus"]);
  expect(item("Naikkan").getAttribute("aria-disabled")).toBe("true");
  act(() => item("Naikkan").click());
  expect(actions.shift).not.toHaveBeenCalled();
  act(() => item("Turunkan").click());
  expect(actions.shift).toHaveBeenCalledWith(pages[0], 1);
  expect(items()).not.toHaveLength(0); // stays open: press again to go further
  act(() => item("Sub-halaman baru").click());
  expect(actions.addSub).toHaveBeenCalledWith(pages[0]);
  await act(async () => await new Promise((r) => setTimeout(r, 40))); // the closing menu gives the focus back

  await openMenu("a1");
  expect(items().map((i) => i.textContent)).toEqual(["Pindahkan ke…", "Naikkan", "Turunkan", "Hapus"]);
  expect(item("Turunkan").getAttribute("aria-disabled")).toBe("true"); // the only sub-page
});

test("while searching there is no reordering (the neighbours are not on screen)", async () => {
  render([page("a"), page("b", { sort_key: "a1" })], { searching: true });
  expect(host.querySelector("[data-page-drag]")).toBeNull();
  await openMenu("a");
  expect(items().map((i) => i.textContent)).toEqual(["Sub-halaman baru", "Pindahkan ke…", "Hapus"]);
});

test("archived project: no drag handle and no writing menu items", () => {
  render([page("a")], { writable: false });
  expect(row("a").querySelector("a")).not.toBeNull();
  expect(host.querySelector("[data-page-drag]")).toBeNull();
  expect(host.querySelector("[data-page-menu]")).toBeNull();
});

test("presence stack aria-label lists the names of users whose presence page_id is the row's page", () => {
  const users = [
    { user_id: "u2", item_id: null, page_id: "a" },
    { user_id: "u3", item_id: null, page_id: "a" },
    { user_id: "u2", item_id: null, page_id: "a" }, // a second tab
    { user_id: "u-me", item_id: null, page_id: "a" }, // never yourself
    { user_id: "u2", item_id: "i1" }, // an api without page_id
    { user_id: "left", item_id: null, page_id: "b" },
  ];
  render([page("a"), page("b", { sort_key: "a1" })], { openBy: pagesOpenBy(users, members, "u-me") });
  const stack = row("a").querySelector("[data-page-presence]")!;
  expect(stack.getAttribute("role")).toBe("img");
  expect(stack.getAttribute("aria-label")).toBe("Sedang dibuka oleh Budi, Sari");
  expect(row("b").querySelector("[data-page-presence]")).toBeNull();
});

test("a colleague's content save re-renders only that page's row", () => {
  const a = page("a");
  const b = page("b", { sort_key: "a1" });
  const b1 = page("b1", { parent_id: "b" });
  const c = page("c", { sort_key: "a2" });
  render([a, b, b1, c]);
  const before = new Map(renders);
  const saved = { version: 2, content_rev: 1, has_content: true, content_updated_by: "u3", content_updated_at: "2026-12-12T04:59:30Z" };
  render([a, b, { ...b1, ...saved }, c]);
  const extra = () => [...renders].filter(([id, n]) => n !== before.get(id)).map(([id]) => id);
  expect(extra()).toEqual(["b1"]);
  expect(row("b1").textContent).toContain("Diubah baru saja oleh Sari");
});

test("overSibling: the sibling under the pointer, else the nearest one", () => {
  const rects = [
    { id: "a", top: 0, bottom: 50 },
    { id: "b", top: 50, bottom: 250 }, // a page with its sub-pages
    { id: "c", top: 250, bottom: 300 },
  ];
  expect(overSibling(rects, 60)).toBe("b");
  expect(overSibling(rects, 240)).toBe("b");
  expect(overSibling(rects, -30)).toBe("a");
  expect(overSibling(rects, 900)).toBe("c");
  expect(overSibling([], 10)).toBeNull();
});

test("a public page says Publik in the list, and so do its sub-pages; switching it off takes both away", () => {
  const pages = [page("a", { is_public: true }), page("b", { parent_id: "a" }), page("c", { sort_key: "a1" })];
  render(pages);
  const marked = () => ["a", "b", "c"].filter((id) => row(id).querySelector("[data-page-public]") !== null);
  expect(marked()).toEqual(["a", "b"]);
  render([{ ...pages[0], is_public: false, version: 2 }, pages[1], pages[2]]);
  expect(marked()).toEqual([]);
});

test("Sub-halaman baru under a public page is for its creator or an admin; others read why not", async () => {
  const theirs = page("a", { is_public: true, created_by: "u2" });
  render([theirs]);
  await openMenu("a");
  const blocked = item("Sub-halaman baru");
  expect(blocked.getAttribute("aria-disabled")).toBe("true");
  expect(blocked.textContent).toContain("Halaman ini publik: hanya pembuatnya atau admin yang bisa menambah sub-halaman.");
  act(() => blocked.click());
  expect(actions.addSub).not.toHaveBeenCalled();

  act(() => root.render(null));
  render([theirs], { me: { id: "u-me", admin: true } });
  await openMenu("a");
  act(() => item("Sub-halaman baru").click());
  expect(actions.addSub).toHaveBeenCalledTimes(1);
});
