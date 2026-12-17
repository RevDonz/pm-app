import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import { UserProvider } from "@/lib/user-context";
import type { Item, User } from "@/lib/types";
import { TooltipProvider } from "@/components/ui/Tooltip";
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
  assignee_ids: [], label_ids: [], created_by: "u-me", requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
} as Item;

function render(props: { loading: boolean; unavailable?: string | null; bare?: boolean; item?: Item }) {
  act(() =>
    root.render(
      <UserProvider value={me}>
        <Comments item={props.item ?? item} members={[]} sync={new ProjectSync("p1", "u-me")} comments={[]} disabled={false} onDirtyChange={() => {}} {...props} />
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

test("a reply to the requester whose email was skipped (daily limit) says so instead of 'dikirim ke pemohon'", () => {
  const c = (id: string, extra: Record<string, unknown>) => ({
    id, item_id: "i1", kind: "comment", author_user_id: "u-me", requester_name: null, body: null, body_text: `isi ${id}`,
    to_requester: true, version: 1, created_at: "2026-12-10T01:00:00Z", edited_at: null, ...extra,
  });
  act(() =>
    root.render(
      <UserProvider value={me}>
        <TooltipProvider>
        <Comments
          item={item}
          members={[]}
          sync={new ProjectSync("p1", "u-me")}
          comments={[c("k1", {}), c("k2", { requester_email_status: "skipped" })] as never}
          loading={false}
          disabled={false}
          onDirtyChange={() => {}}
        />
        </TooltipProvider>
      </UserProvider>,
    ),
  );
  const sent = host.querySelector('[data-comment-id="k1"]')!;
  const skipped = host.querySelector('[data-comment-id="k2"]')!;
  expect(sent.textContent).toContain("dikirim ke pemohon");
  expect(skipped.textContent).toContain("email tidak dikirim (batas harian)");
  expect(skipped.textContent).not.toContain("dikirim ke pemohon");
});

test("the reply option says who gets it: one requester or all of them", () => {
  const e = (n: string) => ({ name: n, email: `${n}@x.id`, confirmed: false, last_email: null });
  const one = { ...item, requester: { name: "sari", email: "sari@x.id", confirmation: null, last_email: null }, requesters: [e("sari")] } as Item;
  render({ loading: false, item: one });
  expect(host.textContent).toContain("Kirim ke pemohon");
  render({ loading: false, item: { ...one, requesters: [e("sari"), e("budi")] } });
  expect(host.textContent).toContain("Kirim ke semua pemohon");
  expect(host.textContent).not.toContain("Kirim ke pemohon");
});
