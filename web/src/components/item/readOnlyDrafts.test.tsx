import { QueryClient } from "@tanstack/react-query";
import { act, useEffect } from "react";
import { withProviders } from "@/components/testProviders";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { COMMENT_DRAFT_DROPPED, Comments } from "./Comments";
import { REQUESTER_DRAFT_DROPPED, RequesterSection } from "./RequesterSection";

// The comment box as a stub that has text as soon as it mounts (TipTap typing is not what is under test here).
vi.mock("./CommentEditor", () => ({
  CommentEditor: ({ onContent }: { onContent?: (has: boolean) => void }) => {
    useEffect(() => onContent?.(true), [onContent]);
    return <div data-comment-editor />;
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me = { id: "u-me", email: "m@x.test", name: "Me", handle: "me", role: "member", avatar_color: "#000", theme: "system", email_notifications: true } as User;
const item: Item = {
  id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "task", title: "Perbaiki faktur", has_description: false, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
  requester: { name: "Sari", email: "sari@contoh.id", confirmation: null, last_email: null }, requesters: [{ name: "Sari", email: "sari@contoh.id", confirmed: false, last_email: null }], bug: null, version: 1,
  created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
};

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

test("a comment draft open when the task turns read-only is dropped: no longer dirty, and a note says so", () => {
  const onDirtyChange = vi.fn();
  const draw = (readOnly: boolean) =>
    act(() =>
      root.render(
        <UserProvider value={me}>
          <Comments item={item} members={[]} sync={new ProjectSync("p1", "u-me")} comments={[]} loading={false} disabled={false} onDirtyChange={onDirtyChange} readOnly={readOnly} />
        </UserProvider>,
      ),
    );
  draw(false);
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(host.querySelector("[data-draft-dropped]")).toBeNull();
  draw(true); // archived by someone else
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  expect(host.querySelector("[data-comment-editor]")).toBeNull();
  expect(host.querySelector("[data-draft-dropped]")?.textContent).toBe(COMMENT_DRAFT_DROPPED);
});

test("an unsaved requester name is dropped when the task turns read-only; no note when nothing was typed", () => {
  const onDirtyChange = vi.fn();
  const qc = new QueryClient();
  const draw = (readOnly: boolean) =>
    act(() =>
      root.render(
        withProviders(
          <RequesterSection item={item} sync={new ProjectSync("p1", "u-me")} save={async () => true} clearError={() => {}} disabled={false} onDirtyChange={onDirtyChange} readOnly={readOnly} />,
          { qc },
        ),
      ),
    );
  draw(false);
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Tambah manual")!.click());
  const label = [...host.querySelectorAll("label")].find((l) => l.textContent?.trim() === "Nama pemohon")!;
  const input = document.getElementById(label.getAttribute("for")!) as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Sari Dewi");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  draw(true);
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  expect(host.querySelector("[data-draft-dropped]")?.textContent).toBe(REQUESTER_DRAFT_DROPPED);
  expect(host.textContent).toContain("Sari"); // the saved name, as text

  act(() => root.unmount());
  root = createRoot(host);
  draw(true);
  expect(host.querySelector("[data-draft-dropped]")).toBeNull();
});
