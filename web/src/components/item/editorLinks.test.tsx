import type { Editor } from "@tiptap/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { CommentEditor } from "./CommentEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The description and the comments share buildExtensions: one editor stands for both.
test("a click on a link in an item editor opens a tab without an opener", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const link = (href: string) => ({ type: "text", text: "klik", marks: [{ type: "link", attrs: { href } }] });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let editor: Editor | null = null;
  await act(async () =>
    root.render(
      <CommentEditor
        members={[]}
        label="Komentar"
        initialDoc={{ type: "doc", content: [{ type: "paragraph", content: [link("https://contoh.co.id/a")] }, { type: "paragraph", content: [link("javascript:alert(1)")] }] }}
        onSubmit={() => {}}
        onEditor={(e) => {
          editor = e ?? editor;
        }}
      />,
    ),
  );
  const { view } = editor!;
  const click = (target: Element) => view.someProp("handleClick", (f) => f(view, 1, { target, button: 0 } as unknown as MouseEvent));
  const [ok, bad] = view.dom.querySelectorAll("a");
  click(ok);
  expect(open.mock.calls).toEqual([["https://contoh.co.id/a", "_blank", "noopener,noreferrer"]]);
  click(bad);
  expect(open).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
  host.remove();
});
