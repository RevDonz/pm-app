import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Member, PageMeta, Snapshot } from "@/lib/types";
import { DeletePageDialog, type DeletePageDialogProps } from "./DeletePageDialog";
import { usePageActions } from "./usePageActions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));

const page: PageMeta = {
  id: "a", project_id: "p1", parent_id: null, title: "Notulen rapat", sort_key: "a0", version: 1, content_rev: 0, has_content: false,
  created_by: "u-me", created_at: "2026-12-12T01:00:00Z", updated_by: "u-me", updated_at: "2026-12-12T03:00:00Z",
  content_updated_by: null, content_updated_at: null,
};
const person = (id: string, name: string) => ({ id, name, handle: id, avatar_color: "#047857", role: "member" }) as Member;
const budi = person("u2", "Budi");
const sari = person("u3", "Sari");

let host: HTMLDivElement;
let root: Root;
let calls: { url: string; method: string }[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    return Promise.resolve(init.method === "DELETE" ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ page: { ...page, version: 3 }, moved_to_top: false }), { status: 200 }));
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 20)));
};
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!;
function show(over: Partial<DeletePageDialogProps> = {}) {
  const props = { page, subPages: 0, people: [], subPeople: [], onConfirm: vi.fn(), onClose: vi.fn(), returnFocus: vi.fn(), ...over };
  act(() => root.render(<DeletePageDialog {...props} />));
  return props;
}

test("delete dialog copy with and without sub-pages; Urungkan calls restore", async () => {
  show();
  expect(dialog()!.querySelector("h2")?.textContent).toBe('Hapus halaman "Notulen rapat"?');
  expect(dialog()!.textContent).toContain("Halaman ini dipindah ke Sampah dan bisa dipulihkan selama 30 hari.");
  show({ subPages: 3 });
  expect(dialog()!.textContent).toContain("Halaman ini dan 3 sub-halamannya dipindah ke Sampah dan bisa dipulihkan selama 30 hari.");
  show({ page: { ...page, title: " " } });
  expect(dialog()!.querySelector("h2")?.textContent).toBe('Hapus halaman "Tanpa judul"?');
  act(() => root.render(null));

  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project: { id: "p1" }, statuses: [], labels: [], members: [], items: [], pages: [page], seq: 1, protocol: 4 } as unknown as Snapshot);
  function Harness() {
    const { remove } = usePageActions({ sync, projectId: "p1", base: "/p/BIL/pages", openId: null, onShow: () => {} });
    const [open, setOpen] = useState(true);
    return open && <DeletePageDialog page={page} subPages={0} people={[]} subPeople={[]} onConfirm={() => void remove(page)} onClose={() => setOpen(false)} returnFocus={() => {}} />;
  }
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness />
      </QueryClientProvider>,
    ),
  );
  expect(calls).toEqual([]);
  await act(async () => button("Hapus").click());
  await settle();
  expect(dialog()).toBeNull();
  expect(calls).toEqual([{ url: "/api/pages/a", method: "DELETE" }]);
  expect(getSnackbar()).toMatchObject({ text: '"Notulen rapat" dipindah ke Sampah.', action: { label: "Urungkan" } });
  act(() => getSnackbar()!.action!.run());
  await settle();
  expect(calls[1]).toEqual({ url: "/api/pages/a/restore", method: "POST" });
  expect(sync.getState().pages.has("a")).toBe(true);
});

test("names the people who have the page or a sub-page open, and ties that to Hapus", () => {
  const note = () => dialog()!.querySelector("[data-delete-people]");
  show();
  expect(note()).toBeNull();
  show({ people: [budi] });
  expect(note()!.textContent).toBe("Budi sedang membuka halaman ini.");
  expect(button("Hapus").getAttribute("aria-describedby")).toBe(note()!.id);
  show({ people: [budi, sari] });
  expect(note()!.textContent).toBe("Budi dan Sari sedang membuka halaman ini.");
  show({ people: [budi, sari, person("u4", "Tono"), person("u5", "Umar")] });
  expect(note()!.textContent).toBe("Budi, Sari, dan 2 orang lain sedang membuka halaman ini.");
  show({ subPages: 1, subPeople: [sari] });
  expect(note()!.textContent).toBe("Sari sedang membuka sub-halamannya.");
  show({ subPages: 1, people: [budi], subPeople: [sari] });
  expect(note()!.textContent).toBe("Budi sedang membuka halaman ini. Sari sedang membuka sub-halamannya.");
});

test("starts on Batal; Batal and Esc close and give the focus back, Hapus confirms once and leaves the focus to the delete", async () => {
  const a = show();
  expect(document.activeElement).toBe(button("Batal"));
  act(() => button("Batal").click());
  expect(a.onClose).toHaveBeenCalledTimes(1);
  expect(a.onConfirm).not.toHaveBeenCalled();
  act(() => root.render(null));
  await settle();
  expect(a.returnFocus).toHaveBeenCalledTimes(1);

  const b = show();
  act(() => void dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(b.onClose).toHaveBeenCalledTimes(1);

  act(() => root.render(null));
  await settle();
  const c = show();
  act(() => {
    button("Hapus").click();
    button("Hapus").click();
  });
  expect(c.onConfirm).toHaveBeenCalledTimes(1);
  expect(c.onClose).toHaveBeenCalled();
  act(() => root.render(null));
  await settle();
  expect(c.returnFocus).not.toHaveBeenCalled();
});
