import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import { UserProvider } from "@/lib/user-context";
import type { Item, User } from "@/lib/types";
import { Comments } from "./Comments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
const item = {
  id: "i1", project_id: "p1", number: 1, key: "BIL-1", type: "task", title: "t", status_id: "s", priority: "none", sort_key: "a0", due_date: null,
  assignee_ids: [], label_ids: [], created_by: "u-me", requester: null, bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
} as Item;

function render(props: { loading: boolean; unavailable?: string | null; bare?: boolean }) {
  act(() =>
    root.render(
      <UserProvider value={me}>
        <Comments item={item} members={[]} sync={new ProjectSync("p1", "u-me")} comments={[]} disabled={false} onDirtyChange={() => {}} {...props} />
      </UserProvider>,
    ),
  );
}

test("offline before the comments loaded: the panel says so instead of 'Memuat komentar…' forever", () => {
  render({ loading: true });
  expect(host.textContent).toContain("Memuat komentar…");
  render({ loading: true, unavailable: "Anda sedang offline. Komentar dimuat saat koneksi kembali." });
  expect(host.textContent).toContain("Anda sedang offline. Komentar dimuat saat koneksi kembali.");
  expect(host.textContent).not.toContain("Memuat komentar…");
  // Loaded: the usual empty text.
  render({ loading: false, unavailable: "x" });
  expect(host.textContent).toContain("Belum ada komentar.");
});

test("inside a PanelSection (bare) there is no second heading or region", () => {
  render({ loading: false, bare: true });
  expect(host.querySelector("h3")).toBeNull();
  expect(host.querySelector("section")).toBeNull();
  render({ loading: false });
  expect(host.querySelector("section h3")?.textContent).toBe("Komentar");
});
