import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { buildPageTree } from "@/lib/pages";
import type { PageMeta } from "@/lib/types";
import { MovePageDialog } from "./MovePageDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = (id: string, over: Partial<PageMeta> = {}): PageMeta => ({
  id, project_id: "p1", parent_id: null, title: `Halaman ${id}`, sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u-me", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null, ...over,
});
const pages = [page("m"), page("mine", { is_public: true, sort_key: "a1" }), page("theirs", { is_public: true, created_by: "u2", sort_key: "a2" }), page("plain", { created_by: "u2", sort_key: "a3" })];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

function show(admin = false, moved = pages[0]) {
  const props = { onMove: vi.fn(), onClose: vi.fn() };
  act(() => root.render(<MovePageDialog page={moved} tree={buildPageTree(pages)} me={{ id: "u-me", admin }} {...props} />));
  return props;
}
const target = (id: string) => document.querySelector<HTMLElement>(`[data-move-target="${id}"]`)!;
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!;
const dialog = () => document.querySelector("[role=dialog]")!;

test("somebody else's public page is not a target, and says why", () => {
  const p = show();
  expect(target("theirs").getAttribute("aria-disabled")).toBe("true");
  expect(dialog().textContent).toContain("Di bawah halaman publik milik orang lain hanya pembuatnya atau admin yang bisa menaruh halaman.");
  act(() => target("theirs").click());
  expect(p.onMove).not.toHaveBeenCalled();
  act(() => target("plain").click());
  expect(p.onMove).toHaveBeenCalledWith("plain");
});

test("moving under a public page asks first", () => {
  const p = show();
  act(() => target("mine").click());
  expect(p.onMove).not.toHaveBeenCalled();
  expect(dialog().textContent).toContain("Halaman ini akan bisa dibaca publik");
  expect(document.activeElement).toBe(button("Batal"));
  act(() => button("Batal").click());
  expect(p.onClose).not.toHaveBeenCalled();
  act(() => target("mine").click());
  act(() => button("Pindahkan").click());
  expect(p.onMove).toHaveBeenCalledWith("mine");
  expect(p.onClose).toHaveBeenCalled();
});

test("an admin may move under anybody's public page, after the same question", () => {
  const p = show(true);
  expect(dialog().textContent).not.toContain("milik orang lain");
  act(() => target("theirs").click());
  act(() => button("Pindahkan").click());
  expect(p.onMove).toHaveBeenCalledWith("theirs");
});

test("somebody else's page goes under no public page, not even one of my own, and says why", () => {
  const p = show(false, pages[3]);
  for (const id of ["mine", "theirs"]) {
    expect(target(id).getAttribute("aria-disabled")).toBe("true");
    act(() => target(id).click());
  }
  expect(p.onMove).not.toHaveBeenCalled();
  expect(dialog().textContent).toContain("Halaman ini dibuat orang lain: hanya pembuatnya atau admin yang bisa memindahkannya ke bawah halaman publik.");
  expect(dialog().textContent).not.toContain("milik orang lain");
  act(() => target("m").click());
  expect(p.onMove).toHaveBeenCalledWith("m");
});

test("an admin moves anybody's page under a public one", () => {
  const p = show(true, pages[3]);
  act(() => target("theirs").click());
  act(() => button("Pindahkan").click());
  expect(p.onMove).toHaveBeenCalledWith("theirs");
});
