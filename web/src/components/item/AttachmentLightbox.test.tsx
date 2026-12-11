import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Attachment } from "@/lib/types";
import { AttachmentLightbox } from "./AttachmentLightbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const img = (id: string): Attachment => ({
  id, item_id: "i1", file_name: `${id}.png`, content_type: "image/png", size_bytes: 10, width: 1, height: 1, has_preview: true,
  uploader_user_id: "u", created_at: "2026-12-11T00:00:00Z",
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
  document.body.innerHTML = "";
});

test("←/→ keep working after the focused arrow button became disabled at the end", () => {
  const images = [img("a"), img("b")];
  let current = "a";
  const draw = () => root.render(<AttachmentLightbox images={images} current={current} onChange={(id) => { current = id; draw(); }} onClose={() => {}} />);
  act(draw);
  const next = document.querySelector<HTMLButtonElement>('button[aria-label="Gambar berikutnya"]')!;
  next.focus();
  act(() => next.click());
  expect(current).toBe("b");
  // The next button is now at the end; wherever focus went, ArrowLeft still moves back.
  act(() => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(current).toBe("a");
  act(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(current).toBe("b");
});
