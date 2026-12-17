import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PublicView } from "@/lib/requesterPage";
import { RequesterView } from "./RequesterView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ fetchView: vi.fn() }));
vi.mock("@/lib/requesterPage", async (orig) => ({ ...(await orig<typeof import("@/lib/requesterPage")>()), fetchView: mocks.fetchView }));

const view = (over: Partial<PublicView> = {}): PublicView => ({
  app_name: "Flow", key: "BIL-1", title: "Cetak ulang", status_category: "awaiting_confirmation", note: null,
  confirmation: { id: "c1", status: "pending", expires_at: "2099-12-18T03:00:00Z", confirmed: 1, total: 3, you_confirmed: false },
  thread: [], can_reply: true, ...over,
});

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

async function show(v: PublicView) {
  mocks.fetchView.mockResolvedValue(v);
  await act(async () => root.render(<RequesterView token="tok" />));
  await act(async () => {});
}
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());

test("pending and not confirmed yet: both buttons and the progress line", async () => {
  await show(view());
  expect(buttons()).toEqual(expect.arrayContaining(["Sudah sesuai", "Belum sesuai"]));
  expect(host.textContent).toContain("1 dari 3 pemohon sudah mengonfirmasi");
});

test("a single requester sees no progress line", async () => {
  await show(view({ confirmation: { id: "c1", status: "pending", expires_at: "2099-12-18T03:00:00Z", confirmed: 0, total: 1, you_confirmed: false } }));
  expect(host.textContent).not.toContain("pemohon sudah mengonfirmasi");
});

test("you confirmed: no Confirm/Reject, a waiting message and progress", async () => {
  await show(view({ confirmation: { id: "c1", status: "pending", expires_at: "2099-12-18T03:00:00Z", confirmed: 2, total: 3, you_confirmed: true } }));
  expect(buttons()).not.toContain("Sudah sesuai");
  expect(buttons()).not.toContain("Belum sesuai");
  expect(host.textContent).toContain("Anda sudah mengonfirmasi. Menunggu pemohon lain.");
  expect(host.textContent).toContain("2 dari 3 pemohon sudah mengonfirmasi");
});

test("the shared thread names each requester, marks mine, and keeps the team as Tim developer", async () => {
  await show(
    view({
      thread: [
        { kind: "member", author_name: "Andi", mine: false, body_text: "Sudah diperbaiki", created_at: "2026-12-10T01:00:00Z" },
        { kind: "requester", author_name: "Sari", mine: true, body_text: "Terima kasih", created_at: "2026-12-10T02:00:00Z" },
        { kind: "requester", author_name: "Budi", mine: false, body_text: "Masih ada yang kurang", created_at: "2026-12-10T03:00:00Z" },
      ],
    }),
  );
  const heads = [...host.querySelectorAll("ol li p:first-child")].map((p) => p.textContent?.replace(/\s+/g, " ").replace(/\d.*$/, "").trim());
  expect(heads[0]).toContain("Tim developer");
  expect(heads[0]).not.toContain("Andi");
  expect(heads[1]).toContain("Sari (Anda)");
  expect(heads[2]).toContain("Budi");
  expect(heads[2]).not.toContain("(Anda)");
});

test("after the round ended the outcome states stay", async () => {
  await show(view({ status_category: "done", can_reply: false, confirmation: { id: "c1", status: "confirmed", expires_at: "2099-12-18T03:00:00Z", confirmed: 3, total: 3, you_confirmed: true } }));
  expect(host.textContent).toContain("Permintaan ini sudah selesai");
  expect(host.textContent).not.toContain("Menunggu pemohon lain");
});
