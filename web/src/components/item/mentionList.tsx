"use client";

import type { SuggestionKeyDownProps, SuggestionOptions, SuggestionProps } from "@tiptap/suggestion";
import { cn } from "@/components/ui/cn";
import type { MentionItem } from "@/lib/itemFields";
import type { Member } from "@/lib/types";

// The "@" list of every editor: descriptions, comments and pages.

export interface Popup {
  items: MentionItem[];
  index: number;
  left: number;
  top: number;
  /** Above the caret instead (near the bottom of the screen): distance from the box's bottom edge. */
  bottom?: number;
  /** What to say when nobody matches. */
  empty?: string;
  pick: (item: MentionItem) => void;
}

/** What the (create-once) mention extension reads from the component, kept current by effects. */
export class MentionEnv {
  members: Member[] = [];
  /** The editor box, to place the list under the caret. */
  box: HTMLElement | null = null;
  constructor(readonly setPopup: (p: Popup | null) => void) {}
  setMembers(m: Member[]) {
    this.members = m;
  }
  setBox(el: HTMLElement | null) {
    this.box = el;
  }
}

const LIST_WIDTH = 240;
/** Six rows of 44 px and the padding: below this much room the list opens upwards. */
const LIST_HEIGHT = 280;

/**
 * Shows the suggestions as a Popup at the caret, kept inside the editor box. `empty` gives the text for a query
 * without a match; without it the list just closes. `flip`: open upwards where there is no room below.
 */
export function mentionPopup(env: MentionEnv, { empty, flip = false }: { empty?: (query: string) => string; flip?: boolean } = {}): NonNullable<SuggestionOptions<MentionItem>["render"]> {
  return () => {
    let items: MentionItem[] = [];
    let index = 0;
    let query = "";
    let pick: Popup["pick"] = () => {};
    let rect: SuggestionProps<MentionItem>["clientRect"];
    const show = () => {
      const at = rect?.();
      const w = env.box?.getBoundingClientRect();
      if ((!items.length && !empty) || !at || !w) return env.setPopup(null);
      const left = Math.max(0, Math.min(at.left - w.left, w.width - LIST_WIDTH));
      const visible = window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
      const up = flip && visible - at.bottom < LIST_HEIGHT && at.top > LIST_HEIGHT;
      env.setPopup({ items, index, left, top: at.bottom - w.top + 4, ...(up && { bottom: w.bottom - at.top + 4 }), ...(!items.length && { empty: empty!(query) }), pick });
    };
    const take = (p: SuggestionProps<MentionItem>, resetIndex: boolean) => {
      items = p.items;
      query = p.query;
      pick = (it) => p.command(it);
      rect = p.clientRect;
      index = resetIndex ? 0 : Math.min(index, Math.max(items.length - 1, 0));
      show();
    };
    return {
      onStart: (p) => take(p, true),
      onUpdate: (p) => take(p, false),
      onKeyDown: ({ event }: SuggestionKeyDownProps) => {
        if (items.length === 0) return false;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          index = (index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
          show();
          return true;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          pick(items[index]);
          return true;
        }
        return false;
      },
      onExit: () => env.setPopup(null),
    };
  };
}

/** The @mention suggestion list under the caret. Rows are 44px tall on touch screens. */
export function MentionListbox({ popup, id }: { popup: Popup; id: string }) {
  const style = popup.bottom === undefined ? { left: popup.left, top: popup.top } : { left: popup.left, bottom: popup.bottom };
  if (popup.empty !== undefined) {
    return (
      <p id={id} role="status" style={style} className="absolute z-10 w-60 rounded-card border border-border bg-surface px-3 py-2 text-sm break-words text-muted shadow-card">
        {popup.empty}
      </p>
    );
  }
  return (
    <ul
      id={id}
      role="listbox"
      aria-label="Sebut anggota"
      style={style}
      className="absolute z-10 w-60 rounded-card border border-border bg-surface p-1 shadow-card"
    >
      {popup.items.map((m, i) => (
        <li
          key={m.id}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === popup.index}
          onMouseDown={(e) => {
            e.preventDefault();
            popup.pick(m);
          }}
          className={cn("flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-sm md:min-h-0", i === popup.index && "bg-accent/15")}
        >
          <span className="font-semibold text-text">@{m.label}</span>
          <span className="truncate text-muted">{m.name}</span>
        </li>
      ))}
    </ul>
  );
}

