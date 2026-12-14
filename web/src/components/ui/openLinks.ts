import { Plugin } from "@tiptap/pm/state";

/**
 * For a TipTap editor with `openOnClick: false`: a click on a link opens it in a new tab that cannot reach this
 * one. (TipTap's own handler calls window.open without noopener.) `allowed` judges the href in the DOM.
 */
export function openLinks(allowed: (href: string) => boolean): Plugin {
  return new Plugin({
    props: {
      handleClick: (view, _pos, event) => {
        const href = view.editable && event.button === 0 && event.target instanceof Element ? event.target.closest("a")?.getAttribute("href") : null;
        if (!href || !allowed(href)) return false;
        window.open(href, "_blank", "noopener,noreferrer");
        return true;
      },
    },
  });
}
