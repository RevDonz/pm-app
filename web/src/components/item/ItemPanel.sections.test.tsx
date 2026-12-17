import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PANEL_SECTIONS_KEY } from "@/lib/panelSections";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { useProject } from "@/lib/sync/useProject";
import type { Item, Project, Snapshot, Status, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { ItemPanel } from "./ItemPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const statuses = [{ id: "s-todo", name: "To Do", category: "unstarted", color: "#000", position: 1 }] as unknown as Status[];
const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
const item: Item = {
  id: "i7", project_id: "p1", number: 7, key: "TK-7", type: "task", title: "Laporan harian", status_id: "s-todo", priority: "none", sort_key: "a0",
  due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1, has_description: false,
  created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: HTMLDivElement;
let root: Root;
let phone = false;

beforeEach(() => {
  phone = false;
  window.matchMedia = ((q: string) => ({
    matches: phone && q.includes("max-width"),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === "/api/items/i7" ? json({ item: { ...item, description: null }, comments: [], activity: [] }) : json({ error: { code: "not_found", message: "x" } }, 404),
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(over: Partial<Item> = {}) {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items: [{ ...item, ...over }], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
  const state = { ...sync.getState(), sync, presence: [], setOpenItem: () => {} } as unknown as ReturnType<typeof useProject>;
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <UserProvider value={me}>
          <ItemPanel itemKey="TK-7" project={state} onClose={() => {}} onOpenKey={() => {}} />
        </UserProvider>
      </QueryClientProvider>,
    ),
  );
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}
/** Closes the panel and opens it again, as a reload would. */
async function reopen() {
  act(() => root.unmount());
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await open();
}
const head = (title: string) => document.querySelector<HTMLButtonElement>(`[data-panel-section="${title}"] h3 button`)!;
const expanded = (title: string) => head(title).getAttribute("aria-expanded");
const click = (title: string) => act(() => head(title).click());

test("laptop: Aktivitas starts folded, Komentar open", async () => {
  await open();
  expect(expanded("Aktivitas")).toBe("false");
  expect(document.querySelector('[data-panel-section="Aktivitas"]')!.textContent).toBe("Aktivitas");
  expect(expanded("Komentar")).toBe("true");
  expect(expanded("Pemohon")).toBe("true");
  // A real button, 44 px on a phone.
  expect(head("Aktivitas").tagName).toBe("BUTTON");
  expect(head("Aktivitas").className).toContain("min-h-11");
});

test("phone: every section starts folded", async () => {
  phone = true;
  await open();
  for (const t of ["Pemohon", "Komentar", "Aktivitas"]) expect(expanded(t)).toBe("false");
});

test("the choice is remembered for each section", async () => {
  await open();
  click("Aktivitas");
  click("Komentar");
  await reopen();
  expect(expanded("Aktivitas")).toBe("true");
  expect(expanded("Komentar")).toBe("false");
  expect(expanded("Pemohon")).toBe("true");
  // Only what was chosen is stored: the rest keeps following the screen's default.
  expect(JSON.parse(localStorage.getItem(PANEL_SECTIONS_KEY)!)).toEqual({ activity: true, comments: false });
});

test("corrupt storage: the defaults, and no crash", async () => {
  localStorage.setItem(PANEL_SECTIONS_KEY, "{not json");
  await open();
  expect(expanded("Aktivitas")).toBe("false");
  expect(expanded("Komentar")).toBe("true");
});

test("storage disabled: the panel opens and still folds and unfolds", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  await open();
  expect(expanded("Aktivitas")).toBe("false");
  click("Aktivitas");
  expect(expanded("Aktivitas")).toBe("true");
});

test("a link to the comments (#komentar) shows them even when folded, without changing the stored choice", async () => {
  localStorage.setItem(PANEL_SECTIONS_KEY, '{"comments":false}');
  window.history.replaceState(null, "", "/p/TK?item=TK-7#komentar");
  await open();
  expect(expanded("Komentar")).toBe("true");
  expect(localStorage.getItem(PANEL_SECTIONS_KEY)).toBe('{"comments":false}');
});

test("a link to the activity (#aktivitas) on a phone shows it", async () => {
  phone = true;
  window.history.replaceState(null, "", "/p/TK?item=TK-7#aktivitas");
  await open();
  expect(expanded("Aktivitas")).toBe("true");
  expect(expanded("Komentar")).toBe("false");
});

test("a linked section is also scrolled into view, once its content has loaded; a plain open scrolls nowhere", async () => {
  const scrolled: (string | null)[] = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.getAttribute("data-panel-section"));
  };
  const frame = () => act(async () => await new Promise((r) => setTimeout(r, 40)));
  await open();
  await frame();
  expect(scrolled).toEqual([]);
  window.history.replaceState(null, "", "/p/TK?item=TK-7#komentar");
  await reopen();
  await frame();
  expect(scrolled).toEqual(["Komentar"]);
});

test("the header offers Bagikan, and shows Publik on a shared task", async () => {
  const share = () => [...document.querySelectorAll("[data-item-panel] button")].find((b) => b.textContent === "Bagikan");
  await open();
  expect(share()).toBeDefined();
  expect(document.querySelector("[data-task-public]")).toBeNull();
  act(() => root.unmount());
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await open({ is_public: true });
  expect(document.querySelector("[data-task-public]")!.textContent).toBe("Publik");
});

test("a file pasted into the share dialog does not become an attachment (which would be public)", async () => {
  await open();
  const uploads = vi.fn();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload = {};
      open = uploads;
      setRequestHeader() {}
      send() {}
      abort() {}
    },
  );
  const paste = async (target: Element) => {
    const file = new File(["x"], "image.png", { type: "image/png" });
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { files: [file], items: [], getData: () => "" } });
    await act(async () => void target.dispatchEvent(ev));
  };
  act(() => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Bagikan")!.click());
  await paste(document.querySelector('[role="switch"], [role="dialog"]:not([data-item-panel]) p')!);
  expect(uploads).not.toHaveBeenCalled();
  // The panel itself still takes it.
  await paste(document.querySelector("[data-panel-heading]")!);
  expect(uploads).toHaveBeenCalled();
});
