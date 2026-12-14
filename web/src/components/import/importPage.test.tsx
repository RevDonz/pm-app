import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import ImportPage from "@/app/(app)/p/[key]/import/page";
import { RouteProjectContext } from "@/components/project/routeProject";
import { markImport, readImportMark } from "@/lib/importRun";
import type { Project, Role, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock("@/lib/sync/useProject", () => ({ useProject: () => mocks.state }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "🚀", is_private: false, created_at: "2026-01-01T00:00:00Z" };
const user = (role: Role): User => ({
  id: "u1", email: "a@b.c", name: "Ani", handle: "ani", role, avatar_color: "", theme: "light", email_notifications: true, email_notify_kinds: [],
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  mocks.state = { status: "ready", project, statuses: [], members: [] };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = ({ role = "admin" as Role, archived = false, userId = "u1" } = {}) =>
  act(() =>
    root.render(
      <UserProvider value={{ ...user(role), id: userId }}>
        <RouteProjectContext.Provider value={{ project, archived }}>
          <ImportPage />
        </RouteProjectContext.Provider>
      </UserProvider>,
    ),
  );
const radio = (name: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${name}"]`)!;
const visible = (el: Element) => !el.closest("[hidden]");
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name);

test("a member is told that only admins import, and gets no wizard", () => {
  render({ role: "member" });
  expect(host.textContent).toContain("Anda tidak punya akses");
  expect(host.textContent).toContain("Hanya admin yang bisa mengimpor task.");
  expect(host.querySelector("input")).toBeNull();
});

test("the sources are radios; another source and back keeps the chosen file", async () => {
  render();
  expect(host.querySelector('input[type="file"]')).toBeNull();
  act(() => radio("Jira").click());
  expect(host.querySelector("h2")!.textContent).toBe("Impor dari Jira ke 🚀 Billing");
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [new File(["x"], "ekspor.csv")] });
  await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
  act(() => radio("Linear").click());
  expect(visible(host.querySelector('[data-testid="picked-file"]')!)).toBe(false);
  act(() => radio("Jira").click());
  expect(visible(host.querySelector('[data-testid="picked-file"]')!)).toBe(true);
});

test("another account in the same tab starts from nothing: no file or preview of the first one", async () => {
  render();
  act(() => radio("Jira").click());
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [new File(["x"], "ekspor.csv")] });
  await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
  render({ userId: "u2" });
  expect(host.querySelector('[data-testid="picked-file"]')).toBeNull();
  expect(radio("Jira").checked).toBe(false);
});

test("an archived project says so and hides the wizard without losing it", () => {
  render();
  act(() => radio("Jira").click());
  render({ archived: true });
  expect(host.textContent).toContain("Proyek ini diarsipkan, jadi tidak bisa menerima impor.");
  expect(visible(radio("Jira"))).toBe(false);
  render();
  expect(radio("Jira").checked).toBe(true);
  expect(visible(radio("Jira"))).toBe(true);
});

test("after a reload during an import: UNCERTAIN, and Impor lagi starts that source again", () => {
  markImport("u1", "p1", "linear");
  render();
  expect(host.textContent).toContain("Impor belum pasti selesai.");
  expect(host.textContent).toContain("pilih berkas ekspor yang sama");
  expect(host.querySelector('a[href="/p/BIL"]')!.textContent).toBe("Buka papan");
  act(() => button("Impor lagi")!.click());
  expect(radio("Linear").checked).toBe(true);
  expect(host.textContent).toContain("Pilih berkas ekspor Linear");
  expect(readImportMark("u1", "p1")).toBeNull();
});
