"use client";

import { cn } from "@/components/ui/cn";
import { IMPORT_SOURCES, SOURCE_NAME, type ImportSource } from "@/lib/importRun";

const FILE_KIND: Record<ImportSource, string> = { trello: "Ekspor papan, JSON", jira: "Ekspor issue, CSV", linear: "Ekspor issue, CSV" };

/** Trello · Jira · Linear as radio cards (spec §5.10.4). */
export function SourcePicker({ value, onChange }: { value: ImportSource | null; onChange: (s: ImportSource) => void }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 font-semibold">Dari mana task-nya?</legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 sm:gap-3">
        {IMPORT_SOURCES.map((s) => (
          <label
            key={s}
            className={cn(
              "flex min-h-14 cursor-pointer items-center gap-3 rounded-card border px-4 py-2",
              "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent",
              value === s ? "border-accent-text bg-accent/10" : "border-border-strong bg-surface hover:bg-bg",
            )}
          >
            <input
              type="radio"
              name="import-source"
              value={s}
              checked={value === s}
              onChange={() => onChange(s)}
              aria-describedby={`import-source-${s}`}
              aria-label={SOURCE_NAME[s]}
              className="size-5 shrink-0 accent-[var(--color-accent-text)] outline-none"
            />
            <span className="flex flex-col">
              <span className="font-semibold">{SOURCE_NAME[s]}</span>
              <span id={`import-source-${s}`} className={cn("text-sm", value === s ? "text-text" : "text-muted")}>
                {FILE_KIND[s]}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
