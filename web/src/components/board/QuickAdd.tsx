"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { afterTaskPanelCloses, isShortcutBlocked, singleKeyShortcutsOn } from "@/lib/shortcuts";
import { EMAIL, parseQuickAdd } from "@/lib/quickadd";
import { matchStakeholders, type Stakeholder } from "@/lib/stakeholders";
import type { Member } from "@/lib/types";
import { RequesterAssist, type RequesterState } from "@/components/stakeholders/RequesterAssist";
import { cn } from "@/components/ui/cn";

const MAX_SUGGESTIONS = 5;

/** The "@xyz" word at the end of the text, if any. */
function pendingHandle(text: string): string | null {
  const m = /(?:^|\s)@([\w.-]*)$/.exec(text);
  return m ? m[1].toLowerCase() : null;
}

/** The word after `req:` at the end of the text ("" right after the colon), if any. */
function pendingRequester(text: string): string | null {
  const m = /(?:^|\s)req:\s*([^\s]*)$/i.exec(text);
  return m ? m[1].toLowerCase() : null;
}

export interface QuickAddProps {
  /** Accessible name, e.g. "Tambah task di To Do". */
  label: string;
  members: Member[];
  /** Resolves to an error message (the text is kept) or null (the text is cleared). */
  onSubmit: (text: string) => Promise<string | null>;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  className?: string;
  /** Default "+ Tambah task…". */
  placeholder?: string;
  /** What the input starts with (a draft kept by the caller). */
  defaultText?: string;
  /** Every text the input holds, the first one and the empty one after a create included. */
  onTextChange?: (text: string) => void;
}

/**
 * One-line task entry. Enter submits and the input keeps focus for the next
 * entry; "@" offers the project's members and "req:" the stakeholders (arrow
 * keys + Enter or Tab to pick).
 */
export function QuickAdd({ label, members, onSubmit, disabled = false, inputRef, className, placeholder = "+ Tambah task…", defaultText = "", onTextChange }: QuickAddProps) {
  const [text, setText] = useState(defaultText);
  const textChanged = useRef(onTextChange);
  useEffect(() => {
    textChanged.current = onTextChange;
  });
  useEffect(() => textChanged.current?.(text), [text]);
  const [error, setError] = useState<string | null>(null);
  /** Highlighted suggestion; -1 until the arrow keys are used (then Enter still submits). */
  const [active, setActive] = useState(-1);
  const [dismissed, setDismissed] = useState(false);
  const busy = useRef(false);
  const id = useId();
  const listId = `${id}-suggest`;
  const errId = `${id}-error`;

  // The stakeholder list and the admin's checkbox; only there while the line has a "req:".
  const hasRequester = /(^|\s)req:/i.test(text);
  const [requester, setRequester] = useState<RequesterState>({ list: [] });
  const stakeholders: Stakeholder[] = hasRequester ? requester.list : [];
  const handle = pendingHandle(text);
  const wanted = pendingRequester(text);
  const suggestions: Array<{ id: string; main: string; sub: string; insert: () => void }> = dismissed
    ? []
    : handle !== null
      ? members
          .filter((m) => m.handle.toLowerCase().startsWith(handle))
          .slice(0, MAX_SUGGESTIONS)
          .map((m) => ({ id: m.id, main: `@${m.handle}`, sub: m.name, insert: () => pick(/@[\w.-]*$/, `@${m.handle} `) }))
      : wanted !== null && !stakeholders.some((s) => s.email === wanted)
        ? matchStakeholders(stakeholders, wanted)
            .slice(0, MAX_SUGGESTIONS)
            .map((s) => ({ id: s.id, main: s.name, sub: s.email, insert: () => pick(/(req:)\s*[^\s]*$/i, `$1${s.email} `) }))
        : [];
  const open = suggestions.length > 0;
  const activeIdx = Math.min(active, suggestions.length - 1);

  function pick(tail: RegExp, replacement: string) {
    setText((t) => t.replace(tail, replacement));
    setDismissed(false);
    setActive(-1);
  }

  async function submit() {
    const value = text.trim();
    if (!value || busy.current || disabled) return;
    busy.current = true;
    setError(null);
    try {
      // What the checkbox says now: the line may have changed by the time the task is made.
      const remember = hasRequester ? requester.remember : undefined;
      const email = remember ? parseQuickAdd(value, { members }).requesterEmail : undefined;
      const err = await onSubmit(value);
      if (err) {
        setError(err);
      } else {
        const failed = remember && email ? await remember(email) : null;
        if (failed) setError(`Task dibuat. ${failed}`);
        // Keep whatever was typed meanwhile.
        setText((cur) => (cur.trim() === value ? "" : cur));
      }
    } finally {
      busy.current = false;
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (open) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((activeIdx + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive(activeIdx <= 0 ? suggestions.length - 1 : activeIdx - 1);
        return;
      }
      // Tab leaves a complete typed email alone (on to the checkbox), unless a suggestion was arrowed to.
      const typedEmail = handle === null && EMAIL.test(wanted ?? "");
      if ((e.key === "Tab" && (activeIdx >= 0 || !typedEmail)) || (e.key === "Enter" && activeIdx >= 0)) {
        e.preventDefault();
        suggestions[Math.max(0, activeIdx)].insert();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  }

  return (
    <div className={className}>
      {/* The suggestions hang under the input, not under what may follow it. */}
      <div className="relative">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && activeIdx >= 0 ? `${id}-opt-${activeIdx}` : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errId : undefined}
          autoComplete="off"
          enterKeyHint="send"
          // The N shortcut's fallback target on pages without their own (components/shortcuts).
          data-quick-add=""
          disabled={disabled}
          value={text}
          placeholder={placeholder}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
            setDismissed(false);
            setActive(-1);
          }}
          onKeyDown={onKeyDown}
          className={cn(
            "min-h-11 w-full rounded-control border bg-surface px-3 text-base text-text placeholder:text-muted md:min-h-9",
            "transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60",
            error ? "border-danger" : "border-border-strong hover:border-muted",
          )}
        />
        {open && (
          <ul
            id={listId}
            role="listbox"
            aria-label={handle !== null ? "Anggota proyek" : "Stakeholder"}
            className="absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden rounded-control border border-border bg-surface shadow-card"
          >
            {suggestions.map((s, i) => (
              <li
                key={s.id}
                id={`${id}-opt-${i}`}
                role="option"
                aria-selected={i === activeIdx}
                // mousedown keeps the input focused
                onMouseDown={(e) => {
                  e.preventDefault();
                  s.insert();
                }}
                className={cn(
                  "flex min-h-11 cursor-pointer items-center gap-2 px-3 text-base md:min-h-9",
                  i === activeIdx ? "bg-accent/15 text-accent-text" : "hover:bg-bg",
                )}
              >
                <span className="shrink-0 font-semibold">{s.main}</span>
                <span className="truncate text-muted">{s.sub}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {hasRequester && <RequesterAssist email={parseQuickAdd(text, { members }).requesterEmail} onChange={setRequester} />}
      {error && (
        <p id={errId} role="alert" className="mt-1 text-xs font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * "N" focuses the element `getTarget()` returns (spec §5.11). Not while typing,
 * with a menu or a dialog other than the task panel open, or with "Pintasan
 * satu tombol" switched off (the palette's "Buat task baru" still works: it
 * sends a synthetic N). With the task panel open, the panel closes first
 * through its own close flow (unsaved text still asks), then the input gets focus.
 */
export function useNewTaskHotkey(getTarget: () => HTMLElement | null) {
  const ref = useRef(getTarget);
  useEffect(() => {
    ref.current = getTarget;
  });
  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key.toLowerCase() !== "n" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat || e.defaultPrevented) return;
      if (isShortcutBlocked(e) || (e.isTrusted && !singleKeyShortcutsOn())) return;
      const usable = (el: HTMLElement | null): el is HTMLElement => !!el && !(el as HTMLInputElement).disabled;
      if (!usable(ref.current())) return;
      e.preventDefault();
      cancel = afterTaskPanelCloses(() => {
        const el = ref.current();
        if (usable(el)) el.focus();
      });
    }
    let cancel = () => {};
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      cancel();
    };
  }, []);
}
