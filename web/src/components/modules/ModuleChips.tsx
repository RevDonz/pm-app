"use client";

import { Boxes } from "lucide-react";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { sortModules } from "@/lib/modules";
import type { Module } from "@/lib/types";

/**
 * The modules of a task in the Daftar's optional "Modul" column (spec §5.8):
 * up to `max` names (2 on phone cards, 1 in the desktop column), then "+N"
 * (every name in its title and aria-label). A module id the store no longer
 * knows (deleted meanwhile) is skipped.
 */
export function ModuleChips({
  ids,
  modules,
  max = 2,
  className,
}: {
  ids: readonly string[] | undefined;
  modules: ReadonlyMap<string, Module>;
  max?: number;
  className?: string;
}) {
  const list = sortModules((ids ?? []).map((id) => modules.get(id)).filter((m): m is Module => !!m));
  if (list.length === 0) return <span className={cn("text-muted", className)}>–</span>;
  const rest = list.length - max;
  return (
    <span data-meta="modules" className={cn("inline-flex min-w-0 max-w-full flex-nowrap items-center gap-1", className)}>
      {list.slice(0, max).map((m) => (
        <Chip key={m.id} title={m.name} className={cn("min-w-0", max === 1 ? "max-w-[8rem]" : "max-w-[7.5rem]")}>
          <span className="truncate">{m.name}</span>
        </Chip>
      ))}
      {rest > 0 && (
        <Chip role="img" aria-label={`dan ${rest} modul lain: ${list.slice(max).map((m) => m.name).join(", ")}`} title={list.slice(max).map((m) => m.name).join(", ")} className="shrink-0">
          +{rest}
        </Chip>
      )}
    </span>
  );
}

/** "Kolom Modul": shows or hides the Daftar's "Modul" column (a per-device choice). */
export function ModuleColumnToggle({ on, onChange, className }: { on: boolean; onChange: (on: boolean) => void; className?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      className={cn(
        "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-control border px-3 text-sm font-semibold transition-colors duration-150 ease-out md:min-h-9",
        on ? "border-accent bg-accent/10 text-accent-text" : "border-border bg-surface text-muted hover:bg-bg hover:text-text",
        className,
      )}
    >
      <Boxes aria-hidden className="size-4" />
      Kolom Modul
    </button>
  );
}
