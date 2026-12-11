"use client";

import { useId, useState, type ReactNode } from "react";
import type { Bug, Item } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import type { FieldName } from "./useItemPatch";

const SEVERITIES = [
  ["minor", "Minor"],
  ["major", "Mayor"],
  ["critical", "Kritis"],
] as const;
const ENVIRONMENTS = [
  ["production", "Production"],
  ["staging", "Staging"],
  ["development", "Development"],
] as const;

const control = cn(
  "w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text",
  "transition-colors duration-150 ease-out hover:border-muted disabled:cursor-not-allowed disabled:opacity-60",
);

const EMPTY: Bug = { severity: null, app_version: null, environment: null, steps: null };
const blank = (v: string): string | null => (v.trim() === "" ? null : v.trim());

export interface BugFieldsProps {
  item: Item;
  save: (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>) => Promise<boolean>;
  error?: string;
  disabled: boolean;
  /** A read-only task: the four values as text (spec §5.3). */
  readOnly?: boolean;
}

const label = (pairs: readonly (readonly [string, string])[], v: string | null) => pairs.find(([k]) => k === v)?.[1] ?? null;

/** Bug-only fields; as text on a read-only task. */
export function BugFields(props: BugFieldsProps) {
  return props.readOnly ? <BugText item={props.item} /> : <EditableBugFields {...props} />;
}

function BugText({ item }: { item: Item }) {
  const bug = item.bug ?? EMPTY;
  const none = <span className="text-muted">Belum diisi</span>;
  const rows: [string, ReactNode][] = [
    ["Tingkat keparahan", label(SEVERITIES, bug.severity) ?? none],
    ["Environment", label(ENVIRONMENTS, bug.environment) ?? none],
    ["Versi aplikasi", bug.app_version || none],
  ];
  return (
    <section aria-label="Detail bug" className="flex flex-col gap-3 rounded-card border border-border p-3">
      <h3 className="px-1 text-sm font-semibold text-text">🐞 Detail bug</h3>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex min-w-0 flex-col gap-1">
            <dt className="text-sm font-semibold text-text">{k}</dt>
            <dd className="break-words text-base text-text">{v}</dd>
          </div>
        ))}
        <div className="flex min-w-0 flex-col gap-1 sm:col-span-2">
          <dt className="text-sm font-semibold text-text">Langkah mereproduksi</dt>
          <dd className="whitespace-pre-wrap break-words text-base text-text">{bug.steps || none}</dd>
        </div>
      </dl>
    </section>
  );
}

/** Bug-only fields. They save as one `bug` object: the server replaces all four. */
function EditableBugFields({ item, save, error, disabled }: BugFieldsProps) {
  const ids = [useId(), useId(), useId(), useId()];
  const bug = item.bug ?? EMPTY;
  const [version, setVersion] = useState<string | null>(null);
  const [steps, setSteps] = useState<string | null>(null);

  const commit = (over: Partial<Bug>) => {
    const next: Bug = {
      severity: bug.severity,
      app_version: blank(version ?? bug.app_version ?? ""),
      environment: bug.environment,
      steps: blank(steps ?? bug.steps ?? ""),
      ...over,
    };
    if (JSON.stringify(next) === JSON.stringify({ ...EMPTY, ...item.bug })) return;
    void save("bug", { bug: next }, { bug: next });
  };

  return (
    <fieldset className="flex flex-col gap-3 rounded-card border border-border p-3">
      <legend className="px-1 text-sm font-semibold text-text">🐞 Detail bug</legend>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={ids[0]} className="text-sm font-semibold text-text">
            Tingkat keparahan
          </label>
          <select
            id={ids[0]}
            value={bug.severity ?? ""}
            disabled={disabled}
            onChange={(e) => commit({ severity: e.target.value || null })}
            className={cn(control, "min-h-11 md:min-h-10")}
          >
            <option value="">Belum diisi</option>
            {SEVERITIES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={ids[1]} className="text-sm font-semibold text-text">
            Environment
          </label>
          <select
            id={ids[1]}
            value={bug.environment ?? ""}
            disabled={disabled}
            onChange={(e) => commit({ environment: e.target.value || null })}
            className={cn(control, "min-h-11 md:min-h-10")}
          >
            <option value="">Belum diisi</option>
            {ENVIRONMENTS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids[2]} className="text-sm font-semibold text-text">
          Versi aplikasi
        </label>
        <input
          id={ids[2]}
          value={version ?? bug.app_version ?? ""}
          disabled={disabled}
          maxLength={100}
          onChange={(e) => setVersion(e.target.value)}
          onBlur={() => {
            if (version === null) return;
            commit({ app_version: blank(version) });
            setVersion(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className={cn(control, "min-h-11 md:min-h-10")}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids[3]} className="text-sm font-semibold text-text">
          Langkah mereproduksi
        </label>
        <textarea
          id={ids[3]}
          value={steps ?? bug.steps ?? ""}
          disabled={disabled}
          rows={4}
          maxLength={10000}
          onChange={(e) => setSteps(e.target.value)}
          onBlur={() => {
            if (steps === null) return;
            commit({ steps: blank(steps) });
            setSteps(null);
          }}
          className={cn(control, "py-2")}
        />
      </div>
      {error && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
    </fieldset>
  );
}
