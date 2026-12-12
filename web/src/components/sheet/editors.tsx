"use client";

import { Check, Search } from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Avatar } from "@/components/ui/Avatar";
import { cn } from "@/components/ui/cn";
import { PRIORITY_LABEL, sortedStatuses, TYPE_LABEL } from "@/lib/board";
import { CATEGORY_TOKEN } from "@/lib/categoryColor";
import { cycleSelectOptions } from "@/lib/cycles";
import { sortModules } from "@/lib/modules";
import type { Item, ItemType, Priority } from "@/lib/types";
import { useTodayWIB } from "@/lib/useNow";
import type { SheetColumnId } from "./columns";
import type { SheetLookup } from "./SheetRow";
import { editorKind, listValue, valueOf, withListDraft, type CellEdit, type DateDraft, type ListDraft } from "./useCellEdit";

interface EditorProps {
  edit: CellEdit;
  item: Item;
  col: SheetColumnId;
  lookup: SheetLookup;
  /** The column's name: the control's accessible name. */
  label: string;
  /** Ids of the texts under the editor (error, note). */
  describedBy: string | undefined;
  /** In the phone sheet: 44 px rows, and a single choice fills the sheet. */
  large: boolean;
}

/** The control for the open cell. Enter, Tab and Esc are CellEditor's; here only what moves inside one control. */
export function EditorControl(props: EditorProps) {
  switch (editorKind(props.col)) {
    case "text":
    case "date":
      return <InputEditor {...props} />;
    case "choice":
      return <ChoiceEditor {...props} />;
    case "list":
      return <ListEditor {...props} />;
  }
}

function InputEditor({ edit, col, label, describedBy, large }: EditorProps) {
  const ref = useRef<HTMLInputElement>(null);
  const date = editorKind(col) === "date";
  useLayoutEffect(() => {
    const el = ref.current!;
    el.focus({ preventScroll: true });
    if (!date) el.setSelectionRange(el.value.length, el.value.length);
  }, [col, date]);
  const value = date ? (edit.draft as DateDraft).text : (edit.draft as string);
  /** Nothing typed yet: the value follows what others save (useCellEdit), and stays selected for the next key to replace. */
  const typed = useRef(false);
  useLayoutEffect(() => {
    if (col === "estimate" && !typed.current) ref.current!.select();
  }, [col, value]);
  /** Chromium fires no change event while a date is half typed in an empty input: its value stays "". */
  const readHalfTyped = (el: HTMLInputElement) => {
    if (date && el.validity.badInput !== (edit.draft as DateDraft).bad) edit.setDraft({ text: el.value, bad: el.validity.badInput } satisfies DateDraft);
  };
  return (
    <input
      ref={ref}
      type={date ? "date" : "text"}
      inputMode={col === "estimate" ? "numeric" : undefined}
      enterKeyHint="done"
      autoComplete="off"
      aria-label={label}
      aria-invalid={edit.error ? true : undefined}
      aria-describedby={describedBy}
      readOnly={edit.busy}
      maxLength={col === "title" ? 400 : undefined}
      value={value}
      onChange={(e) => {
        typed.current = true;
        edit.setDraft(date ? ({ text: e.target.value, bad: e.target.validity.badInput } satisfies DateDraft) : e.target.value);
      }}
      // Before CellEditor sees Enter or Tab, and after every key.
      onKeyDown={(e) => readHalfTyped(e.currentTarget)}
      onKeyUp={(e) => readHalfTyped(e.currentTarget)}
      className={cn(
        "w-full rounded-control border bg-surface text-text outline-none",
        col === "title" && "font-semibold",
        large ? "min-h-11 border-border-strong px-3 text-base focus:border-accent" : "h-full border-transparent px-2 text-sm md:px-2.5",
        edit.error && "border-danger",
      )}
    />
  );
}

interface Option {
  value: string;
  /** What typing finds it by. */
  name: string;
  node: ReactNode;
  disabled?: boolean;
}

const optionClass = (large: boolean, active: boolean, disabled = false) =>
  cn(
    "flex min-w-0 items-center gap-2 rounded-control px-2 text-text",
    large ? "min-h-11 text-base" : "min-h-9 text-sm",
    disabled ? "cursor-default text-muted" : "cursor-pointer hover:bg-bg",
    active && "bg-bg ring-1 ring-inset ring-border-strong",
  );

const dot = (color: string) => <span aria-hidden className="size-2.5 shrink-0 rounded-full ring-1 ring-inset ring-black/10 [[data-theme=dark]_&]:ring-white/20" style={{ backgroundColor: color }} />;

/** Brings the highlighted option into view inside its own list. */
function useOptionInView(list: { current: HTMLElement | null }, activeId: string | undefined) {
  useLayoutEffect(() => {
    if (activeId) list.current?.querySelector(`[id="${activeId}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [list, activeId]);
}

const TYPES: ItemType[] = ["task", "bug", "feature"];
const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];

function useChoices(col: SheetColumnId, item: Item, lookup: SheetLookup): Option[] {
  const today = useTodayWIB();
  return useMemo(() => {
    switch (col) {
      case "status":
        return sortedStatuses([...lookup.statuses.values()]).map((s) => ({
          value: s.id,
          name: s.name,
          node: (
            <>
              {dot(CATEGORY_TOKEN[s.category])}
              <span className="truncate">{s.name}</span>
            </>
          ),
        }));
      case "priority":
        return PRIORITIES.map((p) => ({ value: p, name: PRIORITY_LABEL[p], node: PRIORITY_LABEL[p] }));
      case "type":
        return TYPES.map((t) => ({ value: t, name: t === "feature" ? "Fitur" : t, node: TYPE_LABEL[t] }));
      default:
        return cycleSelectOptions(lookup.cycles.values(), today, item.cycle_id).map((o) => ({
          value: o.value,
          name: o.label,
          node: <span className="truncate">{o.label}</span>,
          disabled: o.disabled,
        }));
    }
  }, [col, item.cycle_id, lookup, today]);
}

/** One of a list: the arrows (or a letter) highlight, Enter and Tab save the highlighted one, a click saves at once. The check mark is the saved one's. */
function ChoiceEditor({ edit, item, col, lookup, label, describedBy, large }: EditorProps) {
  const id = useId();
  const options = useChoices(col, item, lookup);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => list.current!.focus({ preventScroll: true }), []);
  const at = options.findIndex((o) => o.value === edit.draft);
  const saved = valueOf(item, col);
  const activeId = at >= 0 ? `${id}-${at}` : undefined;
  useOptionInView(list, activeId);

  const go = (from: number, step: 1 | -1) => {
    for (let i = from; i >= 0 && i < options.length; i += step) if (!options[i].disabled) return edit.setDraft(options[i].value);
  };
  function onKeyDown(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowDown") go(at + 1, 1);
    else if (e.key === "ArrowUp") go(at < 0 ? options.length - 1 : at - 1, -1);
    else if (e.key === "Home") go(0, 1);
    else if (e.key === "End") go(options.length - 1, -1);
    else if (e.key.length === 1 && e.key !== " ") {
      const letter = e.key.toLowerCase();
      const found = [...options.slice(at + 1), ...options.slice(0, at + 1)].find((o) => !o.disabled && o.name.toLowerCase().startsWith(letter));
      if (found) edit.setDraft(found.value);
    } else if (e.key !== " ") return;
    e.preventDefault();
  }
  return (
    <div
      ref={list}
      role="listbox"
      tabIndex={0}
      aria-label={label}
      aria-activedescendant={activeId}
      aria-describedby={describedBy}
      onKeyDown={onKeyDown}
      className={cn("min-h-0 overflow-y-auto overscroll-contain outline-none", !large && "p-1")}
    >
      {options.map((o, i) => (
        <div
          key={o.value}
          id={`${id}-${i}`}
          role="option"
          aria-selected={o.value === saved}
          aria-disabled={o.disabled || undefined}
          onClick={() => {
            if (o.disabled) return;
            edit.setDraft(o.value);
            void edit.commit("stay");
          }}
          className={optionClass(large, i === at, o.disabled)}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">{o.node}</span>
          {o.value === saved && <Check aria-hidden className="size-4 shrink-0" />}
        </div>
      ))}
    </div>
  );
}

function useListOptions(col: SheetColumnId, lookup: SheetLookup): Option[] {
  return useMemo(() => {
    switch (col) {
      case "assignees":
        return [...lookup.members.values()]
          .sort((a, b) => a.name.localeCompare(b.name, "id"))
          .map((m) => ({
            value: m.id,
            name: `${m.name} ${m.handle}`,
            node: (
              <>
                <Avatar name={m.name} color={m.avatar_color} size="sm" />
                <span className="truncate">{m.name}</span>
                <span className="shrink-0 text-xs text-muted">@{m.handle}</span>
              </>
            ),
          }));
      case "labels":
        return [...lookup.labels.values()]
          .sort((a, b) => a.name.localeCompare(b.name, "id"))
          .map((l) => ({
            value: l.id,
            name: l.name,
            node: (
              <>
                {dot(l.color)}
                <span className="truncate">{l.name}</span>
              </>
            ),
          }));
      default:
        return sortModules(lookup.modules.values()).map((m) => ({ value: m.id, name: m.name, node: <span className="truncate">{m.name}</span> }));
    }
  }, [col, lookup]);
}

/**
 * Several of a list: a combobox over the names. A click or Space ticks; Enter ticks the match while something
 * is typed, and saves otherwise. The ticks are kept as changes to the live value (ListDraft), so what others
 * add or remove meanwhile shows here and stays.
 */
function ListEditor({ edit, item, col, lookup, label, describedBy, large }: EditorProps) {
  const id = useId();
  const all = useListOptions(col, lookup);
  const [query, setQuery] = useState("");
  /** The option the arrows are on; -1: none yet (Enter then takes the first match of what is typed). */
  const [at, setAt] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Not on the phone: its keyboard would cover the list.
    if (large) list.current!.focus({ preventScroll: true });
    else input.current!.focus({ preventScroll: true });
  }, [large]);

  const q = query.trim().toLowerCase();
  const options = q ? all.filter((o) => o.name.toLowerCase().includes(q)) : all;
  const active = at >= 0 ? Math.min(at, options.length - 1) : q && options.length > 0 ? 0 : -1;
  const activeId = active >= 0 ? `${id}-${active}` : undefined;
  useOptionInView(list, activeId);

  const draft = edit.draft as ListDraft;
  const live = listValue(item, col as "assignees" | "labels" | "modules", { modules: lookup.modules as never });
  const ticked = withListDraft(live, draft);
  const toggle = (v: string) => {
    const without = (ids: string[]) => ids.filter((x) => x !== v);
    const next: ListDraft = { add: without(draft.add), remove: without(draft.remove) };
    // Back to how it was: no change of ours, so whatever others do with it stands.
    if (ticked.includes(v)) {
      if (live.includes(v)) next.remove.push(v);
    } else if (!live.includes(v)) next.add.push(v);
    edit.setDraft(next);
  };

  function onKeyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowDown" && options.length > 0) setAt(Math.min(options.length - 1, (at < 0 ? -1 : active) + 1));
    else if (e.key === "ArrowUp" && options.length > 0) setAt(Math.max(0, (at < 0 ? options.length : active) - 1));
    else if (e.key === " " && at >= 0 && options[active]) toggle(options[active].value);
    else if (e.key === "Enter" && q) {
      if (e.repeat || !options[active]) return e.preventDefault();
      toggle(options[active].value);
      setQuery("");
      setAt(-1);
    } else return;
    e.preventDefault(); // CellEditor leaves a key that was used here
  }

  return (
    <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col">
      <div className={cn("relative shrink-0", large ? "pb-2" : "border-b border-border p-1")}>
        <Search aria-hidden className={cn("pointer-events-none absolute top-1/2 size-4 -translate-y-1/2 text-muted", large ? "left-3 -mt-1" : "left-3")} />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label={label}
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          aria-describedby={describedBy}
          autoComplete="off"
          placeholder="Cari…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setAt(-1);
          }}
          className={cn("w-full rounded-control border bg-surface pl-8 pr-2 text-text outline-none placeholder:text-muted", large ? "min-h-11 border-border-strong pl-9 text-base focus:border-accent" : "min-h-8 border-transparent text-sm")}
        />
      </div>
      <div
        ref={list}
        id={`${id}-list`}
        role="listbox"
        aria-multiselectable="true"
        aria-label={label}
        tabIndex={-1}
        className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none", !large && "p-1")}
      >
        {options.map((o, i) => {
          const on = ticked.includes(o.value);
          return (
            <div
              key={o.value}
              id={`${id}-${i}`}
              role="option"
              aria-selected={on}
              onMouseDown={(e) => e.preventDefault()} // the input keeps the focus
              onClick={() => toggle(o.value)}
              className={optionClass(large, i === active)}
            >
              <span aria-hidden className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border", on ? "border-accent-text bg-accent-text text-on-accent" : "border-border-strong bg-surface")}>
                {on && <Check className="size-3" />}
              </span>
              {o.node}
            </div>
          );
        })}
      </div>
      {options.length === 0 && <p className="px-3 py-2 text-sm text-muted">{all.length === 0 ? "Belum ada pilihan" : "Tidak ada yang cocok."}</p>}
      {!large && all.length > 0 && <p className="shrink-0 border-t border-border px-3 py-1.5 text-xs text-muted">Spasi memilih · Enter menyimpan</p>}
    </div>
  );
}
