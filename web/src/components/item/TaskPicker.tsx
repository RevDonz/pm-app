"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { localTaskMatches, SEARCH_DEBOUNCE_MS, searchErrorText } from "@/lib/palette";
import { MAX_QUERY_CHARS, searchItems } from "@/lib/search";
import { parseParentKey } from "@/lib/subtasks";
import type { Item } from "@/lib/types";
import { cn } from "@/components/ui/cn";

export const NOT_FOUND = "Task tidak ditemukan.";
/** Rows shown at most (the board's best matches first, then the archive's). */
export const PICKER_MAX = 8;
const ARCHIVE_STALE_MS = 30_000;

export interface TaskPickerProps {
  projectId: string;
  /** The project key, so "12" or "#12" finds KEY-12. */
  projectKey: string;
  /** The project's board items (the store). */
  items: Iterable<Item>;
  /** Never offered: the item itself, and whatever the caller rules out. */
  exclude: Iterable<string>;
  onPick: (item: Item) => void;
  /** The combobox's accessible name. */
  label: string;
  /**
   * Also search the project's archived tasks (GET /api/search scope=archived,
   * debounced), labelled "arsip": the relation picker (ruling F5). The parent
   * picker is active only.
   */
  includeArchived?: boolean;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
}

/** Text after the debounce; "" at once when cleared. */
function useDebounced(text: string, ms: number): string {
  const [shown, setShown] = useState(text);
  useEffect(() => {
    if (text === "") return;
    const t = setTimeout(() => setShown(text), ms);
    return () => clearTimeout(t);
  }, [text, ms]);
  return text === "" ? "" : shown;
}

/**
 * A combobox over the project's tasks, by key ("BIL-12", "12") or title. The
 * board's tasks answer at once from the store; with includeArchived the
 * archive answers after a debounce (the api allows 60 searches a minute, F26).
 * The list sits under the input (not a popup), so it works the same inside a
 * popover and inside a phone sheet.
 */
export function TaskPicker({ projectId, projectKey, items, exclude, onPick, label, includeArchived = false, placeholder, disabled, autoFocus }: TaskPickerProps) {
  const uid = useId();
  const listId = `${uid}-list`;
  const [text, setText] = useState("");
  const [active, setActive] = useState<{ text: string; index: number }>({ text: "", index: -1 });
  const q = text.trim();
  const asKey = q === "" ? null : parseParentKey(q, projectKey);
  const skip = useMemo(() => new Set(exclude), [exclude]);

  const local = useMemo(() => {
    const pool = [...items].filter((it) => !skip.has(it.id));
    if (q === "") return [...pool].sort((a, b) => b.number - a.number).slice(0, PICKER_MAX);
    const exact = asKey ? pool.find((it) => it.key === asKey) : undefined;
    const rest = localTaskMatches(pool, q, PICKER_MAX + 1).filter((it) => it !== exact);
    return (exact ? [exact, ...rest] : rest).slice(0, PICKER_MAX);
  }, [items, skip, q, asKey]);

  const asked = useDebounced(includeArchived ? q : "", SEARCH_DEBOUNCE_MS);
  // A key is asked as the full key ("12" → "T-12"), which the api matches as a key.
  const askedQ = asked === "" ? "" : (parseParentKey(asked, projectKey) ?? asked);
  const archive = useQuery({
    queryKey: ["task-picker", projectId, askedQ],
    queryFn: ({ signal }) => searchItems({ q: askedQ, projectId, scope: "archived", limit: PICKER_MAX, signal }),
    enabled: askedQ !== "",
    staleTime: ARCHIVE_STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const archived = useMemo(() => {
    if (!includeArchived || q === "" || asked !== q || !archive.data) return [];
    const seen = new Set(local.map((it) => it.id));
    // Same project only (project_id narrows already; belt and braces), never the excluded ones.
    return archive.data.map((r) => r.item).filter((it) => it.project_id === projectId && !skip.has(it.id) && !seen.has(it.id));
  }, [includeArchived, q, asked, archive.data, local, projectId, skip]);

  const rows = useMemo(
    () => [...local.map((item) => ({ item, archived: false })), ...archived.map((item) => ({ item, archived: true }))].slice(0, PICKER_MAX),
    [local, archived],
  );
  const waiting = includeArchived && q !== "" && (asked !== q || archive.isFetching);
  const error = includeArchived && q !== "" && asked === q && archive.isError ? searchErrorText(archive.error) : null;
  const nothing = q !== "" && rows.length === 0 && !waiting && !error;
  const visibleLine = error ?? (nothing ? NOT_FOUND : waiting && rows.length === 0 ? "Mencari…" : null);
  const index = active.text === text ? Math.min(active.index, rows.length - 1) : -1;
  const optId = (i: number) => `${uid}-opt-${i}`;

  const move = (d: 1 | -1) => {
    if (rows.length === 0) return;
    const next = index < 0 ? (d === 1 ? 0 : rows.length - 1) : (index + d + rows.length) % rows.length;
    setActive({ text, index: next });
    document.getElementById(optId(next))?.scrollIntoView({ block: "nearest" });
  };
  const pick = (it: Item) => {
    if (!disabled) onPick(it);
  };

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <input
        role="combobox"
        aria-label={label}
        aria-expanded={rows.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={index >= 0 ? optId(index) : undefined}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={disabled}
        maxLength={MAX_QUERY_CHARS}
        value={text}
        placeholder={placeholder ?? "Ketik kode atau judul task"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            move(1);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            move(-1);
          } else if (e.key === "Enter") {
            e.preventDefault();
            // Enter with nothing highlighted takes an exact key match.
            const row = index >= 0 ? rows[index] : rows.length > 0 && asKey && rows[0].item.key === asKey ? rows[0] : undefined;
            if (row) pick(row.item);
          }
        }}
        className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text placeholder:text-muted md:min-h-9 md:text-sm"
      />
      <ul id={listId} role="listbox" aria-label={label} className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain">
        {rows.map(({ item: it, archived: inArchive }, i) => {
          const on = i === index;
          return (
            <li
              key={it.id}
              id={optId(i)}
              role="option"
              aria-selected={on}
              aria-disabled={disabled || undefined}
              data-task-option={it.key}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => !on && setActive({ text, index: i })}
              onClick={() => pick(it)}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-sm md:min-h-9",
                on ? "bg-accent/10 shadow-[inset_3px_0_0_var(--accent)]" : "hover:bg-bg",
                disabled && "cursor-not-allowed opacity-60",
              )}
            >
              <span className="shrink-0 text-xs font-semibold text-muted tabular-nums">{it.key}</span>
              <span className="min-w-0 flex-1 truncate text-text">{it.title}</span>
              {inArchive && (
                <span className="shrink-0 rounded-chip border border-border px-1.5 text-xs font-semibold leading-5 text-muted">arsip</span>
              )}
            </li>
          );
        })}
      </ul>
      {/* One live region: the visible line when there is one, else the count for screen readers. */}
      <p role="status" className={visibleLine ? cn("px-2 text-sm", error ? "font-semibold text-danger" : "text-muted") : "sr-only"}>
        {visibleLine ?? (q === "" ? "" : `${rows.length} task`)}
      </p>
    </div>
  );
}
