import { afterEach, describe, expect, test, vi } from "vitest";
import {
  buildPageTree,
  changedText,
  createPage,
  deletePage,
  dropPosition,
  fetchCollabToken,
  fetchPage,
  fetchRevision,
  fetchRevisions,
  fetchTrash,
  filterPageTree,
  GENERAL_PROJECT,
  isPageEditor,
  keepOpenBy,
  pagesBase,
  projectBase,
  moveTargets,
  pageTitle,
  patchPage,
  restorePage,
} from "./pages";
import type { Member, PageMeta } from "./types";

const page = (id: string, over: Partial<PageMeta> = {}): PageMeta => ({
  id, project_id: "p1", parent_id: null, title: id.toUpperCase(), sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u1", created_at: "2026-12-12T01:00:00Z", updated_by: "u1", updated_at: "2026-12-12T01:00:00Z",
  content_updated_by: null, content_updated_at: null, ...over,
});
const shape = (tree: ReturnType<typeof buildPageTree>) => tree.map((n) => [n.page.id, n.children.map((c) => c.id)]);

describe("tree", () => {
  test("buildPageTree orders by sort_key then id and lifts children of a missing parent to the top", () => {
    const tree = buildPageTree([
      page("c", { sort_key: "a1" }),
      page("b", { sort_key: "a1" }),
      page("z", { sort_key: "Zz" }), // code units, like COLLATE "C": "Z" < "a"
      page("a", { sort_key: "a0" }),
      page("b2", { parent_id: "b", sort_key: "a1" }),
      page("b1", { parent_id: "b", sort_key: "a0" }),
      page("orphan", { parent_id: "gone", sort_key: "a05" }),
    ]);
    expect(shape(tree)).toEqual([["z", []], ["a", []], ["orphan", []], ["b", ["b1", "b2"]], ["c", []]]);
  });

  test("a child of a sub-page (the api never allows it) still shows, at the top", () => {
    const tree = buildPageTree([page("a"), page("b", { parent_id: "a" }), page("c", { parent_id: "b", sort_key: "a1" })]);
    expect(shape(tree)).toEqual([["a", ["b"]], ["c", []]]);
  });

  test("moveTargets excludes the page itself and offers only 'Tingkat atas' for a page with children", () => {
    const tree = buildPageTree([page("a"), page("b", { sort_key: "a1", title: " " }), page("c", { sort_key: "a2" }), page("a1", { parent_id: "a" })]);
    expect(moveTargets(tree[2].page, tree, { id: "u", admin: false })).toEqual([
      { id: null, label: "Tingkat atas" },
      { id: "a", label: "A" },
      { id: "b", label: "Tanpa judul" },
    ]);
    expect(moveTargets(tree[0].children[0], tree, { id: "u", admin: false }).map((t) => t.id)).toEqual([null, "a", "b", "c"]);
    expect(moveTargets(tree[0].page, tree, { id: "u", admin: false })).toEqual([{ id: null, label: "Tingkat atas" }]);
  });

  test("dropPosition returns after_id of the new previous sibling, or before_id when dropped first", () => {
    const s = [page("a"), page("b"), page("c")];
    expect(dropPosition(s, "a", 2)).toEqual({ after_id: "c" });
    expect(dropPosition(s, "a", 1)).toEqual({ after_id: "b" });
    expect(dropPosition(s, "c", 1)).toEqual({ after_id: "a" });
    expect(dropPosition(s, "c", 0)).toEqual({ before_id: "a" });
    expect(dropPosition([page("a")], "a", 0)).toEqual({});
  });

  test("filterPageTree matches titles without case and keeps the parent of a matching sub-page", () => {
    const tree = buildPageTree([
      page("a", { title: "Notulen" }),
      page("a1", { parent_id: "a", title: "Rapat SENIN" }),
      page("a2", { parent_id: "a", title: "Lain", sort_key: "a1" }),
      page("b", { title: "", sort_key: "a1" }),
      page("c", { title: "Rapat besar", sort_key: "a2" }),
    ]);
    expect(filterPageTree(tree, "  ")).toBe(tree);
    expect(shape(filterPageTree(tree, "rapat"))).toEqual([["a", ["a1"]], ["c", []]]);
    expect(shape(filterPageTree(tree, "notulen"))).toEqual([["a", []]]);
    expect(shape(filterPageTree(tree, "tanpa jud"))).toEqual([["b", []]]);
    expect(filterPageTree(tree, "xyz")).toEqual([]);
  });
});

test("pageTitle shows 'Tanpa judul' for blank titles", () => {
  expect(pageTitle({ title: "" })).toBe("Tanpa judul");
  expect(pageTitle({ title: "  " })).toBe("Tanpa judul");
  expect(pageTitle({ title: "Spesifikasi" })).toBe("Spesifikasi");
});

test("changedText names the later of the metadata and the content change", () => {
  const now = Date.parse("2026-12-12T05:00:00Z");
  const members = new Map([["u2", { id: "u2", name: "Budi" } as Member]]);
  const p = page("a", { updated_by: "u2", updated_at: "2026-12-12T03:00:00Z" });
  expect(changedText(p, members, "me", now)).toBe("Diubah 2 jam lalu oleh Budi");
  // The api writes WIB stamps too: instants, not strings, are compared.
  expect(changedText({ ...p, content_updated_by: "me", content_updated_at: "2026-12-12T11:30:00+07:00" }, members, "me", now)).toBe("Diubah 30 menit lalu oleh Anda");
  expect(changedText({ ...p, updated_by: "left" }, members, "me", now)).toBe("Diubah 2 jam lalu oleh anggota lain");
  expect(changedText({ ...p, updated_by: null }, members, "me", now)).toBe("Diubah 2 jam lalu");
});

test("keepOpenBy keeps the map when nothing changed, and the lists of the pages that did not", () => {
  const [budi, sari] = [{ id: "u2" }, { id: "u3" }] as Member[];
  const prev = new Map([["a", [budi, sari]], ["b", [sari]]]);
  expect(keepOpenBy(prev, new Map([["b", [sari]], ["a", [budi, sari]]]))).toBe(prev);
  const next = keepOpenBy(prev, new Map([["a", [budi]], ["b", [sari]]]));
  expect(next.get("a")).toEqual([budi]);
  expect(next.get("b")).toBe(prev.get("b"));
  expect([...keepOpenBy(prev, new Map([["b", [sari]]])).keys()]).toEqual(["b"]);
});

describe("REST", () => {
  afterEach(() => vi.unstubAllGlobals());
  const calls = (body: unknown, status = 200) => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      void [url, init];
      return status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", f);
    return f;
  };
  const sent = (f: ReturnType<typeof calls>) => {
    const [url, init] = f.mock.calls[0];
    return { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, cmid: new Headers(init?.headers).get("X-Client-Mutation-Id") };
  };

  test("writes carry X-Client-Mutation-Id and unwrap the page", async () => {
    let f = calls({ page: page("n") }, 201);
    expect((await createPage("p1", { title: "", parent_id: "a" }, "cm1")).id).toBe("n");
    expect(sent(f)).toEqual({ url: "/api/projects/p1/pages", method: "POST", body: { title: "", parent_id: "a" }, cmid: "cm1" });

    f = calls({ page: page("n") });
    await patchPage("n", { parent_id: null, after_id: "x" });
    expect(sent(f)).toMatchObject({ url: "/api/pages/n", method: "PATCH", body: { parent_id: null, after_id: "x" } });
    expect(sent(f).cmid).toMatch(/^[0-9a-f-]{36}$/); // made when the caller has none

    f = calls(null, 204);
    await expect(deletePage("n", "cm2")).resolves.toBeUndefined();
    expect(sent(f)).toMatchObject({ url: "/api/pages/n", method: "DELETE", cmid: "cm2" });

    f = calls({ page: page("n"), moved_to_top: true });
    expect((await restorePage("n", "cm3")).moved_to_top).toBe(true);
    expect(sent(f)).toMatchObject({ url: "/api/pages/n/restore", method: "POST", cmid: "cm3" });
  });

  test("reads use the endpoints of spec §5.6.2", async () => {
    let f = calls({ page: page("n"), content: null, mode: "read" });
    expect((await fetchPage("n")).mode).toBe("read");
    expect(sent(f)).toMatchObject({ url: "/api/pages/n", method: "GET", cmid: null });
    f = calls({ pages: [page("n")] });
    expect(await fetchTrash("p1")).toHaveLength(1);
    expect(sent(f).url).toBe("/api/projects/p1/pages/trash");
    f = calls({ revisions: [{ id: "r1", created_at: "x", editors: [] }] });
    expect((await fetchRevisions("n"))[0].id).toBe("r1");
    expect(sent(f).url).toBe("/api/pages/n/revisions");
    f = calls({ revision: { id: "r1", page_id: "n", created_at: "x" }, content: {} });
    expect((await fetchRevision("r1")).revision.page_id).toBe("n");
    expect(sent(f).url).toBe("/api/page-revisions/r1");
    f = calls({ token: "t", expires_at: "x", url: "/collab", document: "page:n", mode: "write" });
    expect((await fetchCollabToken("n")).document).toBe("page:n");
    expect(sent(f)).toMatchObject({ url: "/api/pages/n/collab-token", method: "POST" });
  });
});

describe("addresses of pages", () => {
  test("a project's under /p/KEY, a general page's under /pages", () => {
    expect(pagesBase("BIL")).toBe("/p/BIL/pages");
    expect(projectBase("BIL")).toBe("/p/BIL");
    // The api sends "" as the key of the general pages' hidden project.
    expect(GENERAL_PROJECT.key).toBe("");
    expect(pagesBase("")).toBe("/pages");
    expect(projectBase("")).toBe("");
  });

  test("an open page is told apart from the list and the trash in both places", () => {
    for (const p of ["/p/BIL/pages/x", "/pages/x", "/pages/x/"]) expect(isPageEditor(p)).toBe(true);
    for (const p of ["/p/BIL/pages", "/pages", "/pages/trash", "/p/BIL/pages/trash", "/inbox", null]) expect(isPageEditor(p)).toBe(false);
  });
});
