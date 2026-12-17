"use client";

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { matchStakeholders, useStakeholders, type Stakeholder } from "@/lib/stakeholders";
import { cn } from "@/components/ui/cn";

const MAX_SHOWN = 8;

/**
 * A search box over the stakeholder list, shown only when the list has entries. Picking takes a click or Enter:
 * nothing changes while arrowing through (a change of requester can send an email). The list sits in the flow, so a
 * scrolling dialog or panel never cuts it off.
 */
export function StakeholderPicker({ onPick, disabled = false, selected, label = "Pilih dari stakeholder" }: { onPick: (s: Stakeholder) => void; disabled?: boolean; /** Emails already chosen (several can be picked, one after the other): shown ticked, not pickable again. */ selected?: readonly string[]; label?: string }) {
  const list = useStakeholders().data;
  const id = useId();
  const listId = `${id}-list`;
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // The list scrolls: keep the arrowed-to option in it.
  useEffect(() => {
    if (active >= 0) document.getElementById(`${id}-opt-${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, id]);
  if (!list || list.length === 0) return null;

  const found = matchStakeholders(list, query);
  const shown = found.slice(0, MAX_SHOWN);
  const expanded = open && !disabled;
  const activeIdx = Math.min(active, shown.length - 1);

  const close = () => {
    setOpen(false);
    setActive(-1);
    setQuery("");
  };
  const taken = (s: Stakeholder) => !!selected?.some((e) => e.toLowerCase() === s.email.toLowerCase());
  const pick = (s: Stakeholder) => {
    if (taken(s)) return;
    close();
    onPick(s);
  };

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!expanded) return setOpen(true);
      if (shown.length === 0) return;
      setActive(e.key === "ArrowDown" ? (activeIdx + 1) % shown.length : activeIdx <= 0 ? shown.length - 1 : activeIdx - 1);
    } else if (e.key === "Enter") {
      e.preventDefault(); // never submits the form around it
      if (!expanded) return;
      const s = shown[activeIdx] ?? (query.trim() ? shown[0] : undefined);
      if (s) pick(s);
    } else if (e.key === "Escape" && expanded) {
      e.preventDefault();
      close();
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold text-text">
        {label}
      </label>
      <input
        id={id}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded && activeIdx >= 0 ? `${id}-opt-${activeIdx}` : undefined}
        // Esc belongs to the open list, not to the sheet or dialog around it.
        data-esc-scope={expanded ? "" : undefined}
        autoComplete="off"
        placeholder="Cari nama atau email…"
        disabled={disabled}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onClick={() => setOpen(true)}
        onBlur={close}
        onKeyDown={onKeyDown}
        className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text placeholder:text-muted hover:border-muted disabled:cursor-not-allowed disabled:opacity-60 md:min-h-10"
      />
      {expanded && (
        <>
          <ul id={listId} role="listbox" aria-label="Stakeholder" className="max-h-56 overflow-y-auto rounded-control border border-border bg-surface">
            {shown.map((s, i) => (
              <li
                key={s.id}
                id={`${id}-opt-${i}`}
                role="option"
                aria-selected={i === activeIdx}
                aria-disabled={taken(s) || undefined}
                // Keeps the focus in the box: blur would close the list before the click.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(s)}
                className={cn("flex min-h-11 flex-col justify-center px-3 py-1", taken(s) ? "cursor-not-allowed opacity-60" : "cursor-pointer", i === activeIdx ? "bg-accent/15 text-accent-text" : !taken(s) && "hover:bg-bg")}
              >
                <span className="truncate text-base font-semibold">
                  {taken(s) && <span aria-hidden="true">✓ </span>}
                  {s.name}
                  {taken(s) && <span className="sr-only"> (sudah ditambahkan)</span>}
                </span>
                <span className="truncate text-sm text-muted">{s.email}</span>
              </li>
            ))}
          </ul>
          <p role="status" className={found.length === shown.length && found.length > 0 ? "sr-only" : "text-xs text-muted"}>
            {found.length === 0
              ? "Tidak ada yang cocok. Ketik nama dan email di bawah."
              : found.length > shown.length
                ? `${found.length - shown.length} lainnya. Ketik untuk menyaring.`
                : `${found.length} stakeholder`}
          </p>
        </>
      )}
    </div>
  );
}
