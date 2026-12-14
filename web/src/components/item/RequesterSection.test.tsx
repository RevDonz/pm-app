import { withProviders } from "@/components/testProviders";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item } from "@/lib/types";
import { RequesterSection } from "./RequesterSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item: Item = {
  id: "i1", project_id: "p1", number: 7, key: "BIL-7", type: "task", title: "Perbaiki faktur", has_description: false, description_rev: 0, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
  requester: { name: "Sari", email: "sari@contoh.id", confirmation: null, last_email: null }, bug: null, version: 1,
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

function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const input = (label: string) => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent?.trim() === label)!;
  return document.getElementById(l.getAttribute("for")!) as HTMLInputElement;
};

test("closing the panel with an unsaved requester name asks first: the section reports it dirty", () => {
  const onDirtyChange = vi.fn();
  act(() =>
    root.render(
      withProviders(<RequesterSection item={item} sync={new ProjectSync("p1", "u-me")} save={async () => true} clearError={() => {}} disabled={false} onDirtyChange={onDirtyChange} />),
    ),
  );
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  type(input("Nama pemohon"), "Sari Dewi");
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  type(input("Nama pemohon"), "Sari"); // back to the saved value
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  type(input("Email pemohon"), "baru@contoh.id");
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
});
