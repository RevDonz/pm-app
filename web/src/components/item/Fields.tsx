"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { formatDueDate, PRIORITY_LABEL, TYPE_LABEL } from "@/lib/board";
import { cycleSelectOptions } from "@/lib/cycles";
import { sortModules } from "@/lib/modules";
import { parseDueInput, validateTitle } from "@/lib/itemFields";
import { inIntake } from "@/lib/readOnly";
import type { Cycle, Item, ItemType, Label, Member, Module, Priority } from "@/lib/types";
import { useTodayWIB } from "@/lib/useNow";
import { Avatar } from "@/components/ui/Avatar";
import { cn } from "@/components/ui/cn";
import { EstimateField } from "./EstimateField";
import type { FieldName } from "./useItemPatch";

export interface FieldsProps {
  item: Item;
  members: Member[];
  labels: Label[];
  /** Latest version of the item (optimistic patches included), read at click time. */
  current: () => Item | undefined;
  save: (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>) => Promise<boolean>;
  errors: Partial<Record<FieldName, string>>;
  disabled: boolean;
  /** The api speaks protocol 3: show start date and estimate (hidden against a 1.1 api). */
  fase2?: boolean;
  /** An archived project: the Fase 2 fields cannot be changed. */
  locked?: boolean;
  /**
   * A read-only task (lib/readOnly itemReadOnly: archived, or of an archived
   * project): every field is shown as text, not as a disabled control (spec §5.3).
   */
  readOnly?: boolean;
  /** The project's cycles: the "Siklus (sprint)" select shows when given (fase2). */
  cycles?: ReadonlyMap<string, Cycle>;
  /** --- T33: the project's modules: the "Modul" multi-select shows when given (fase2). */
  modules?: ReadonlyMap<string, Module>;
}

/** invalid_dates (spec §5.2), also checked here before anything is sent. */
export const DATES_ERROR = "Tanggal mulai harus sebelum atau sama dengan tenggat.";

const control = cn(
  "min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text md:min-h-10",
  "transition-colors duration-150 ease-out hover:border-muted disabled:cursor-not-allowed disabled:opacity-60",
);

function Field({ label, htmlFor, error, hint, children }: { label: string; htmlFor?: string; error?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div data-field className="flex min-w-0 flex-col gap-1">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-sm font-semibold text-text">
          {label}
        </label>
      ) : (
        <span className="text-sm font-semibold text-text">{label}</span>
      )}
      {children}
      {hint && <p className="text-xs text-muted">{hint}</p>}
      {error && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Fits a textarea's height to its text: on every change of `value`, and when
 * its width changes (a rotated phone, the panel resized). A box that is not
 * laid out yet (scrollHeight 0) is left alone until it is.
 */
function useAutoHeight(ref: RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
      else el.style.height = "";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return; // our own height change
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, value]);
}

/** Inline title: commit on blur or Enter, Esc puts the saved title back. */
export function TitleField({ item, save, error, disabled, readOnly = false }: Pick<FieldsProps, "item" | "save" | "disabled" | "readOnly"> & { error?: string }) {
  if (readOnly) {
    return (
      <p data-panel-title className="break-words text-2xl font-bold text-text">
        {item.title}
      </p>
    );
  }
  return <EditableTitle item={item} save={save} error={error} disabled={disabled} />;
}

function EditableTitle({ item, save, error, disabled }: Pick<FieldsProps, "item" | "save" | "disabled"> & { error?: string }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const shown = draft ?? item.title;
  const box = useRef<HTMLTextAreaElement>(null);
  useAutoHeight(box, shown);

  const commit = async () => {
    if (draft === null) return;
    const check = validateTitle(draft);
    if (!check.ok) {
      setInvalid(check.error);
      return;
    }
    setInvalid(null);
    if (check.value === item.title) {
      setDraft(null);
      return;
    }
    setDraft(null);
    const ok = await save("title", { title: check.value }, { title: check.value });
    if (!ok) setDraft(check.value); // keep what was typed next to the error
  };

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="sr-only">
        Judul
      </label>
      {/* A textarea that grows with the text, so a long title wraps instead of being cut (phones); one line of
          text all the same: Enter saves, and pasted line breaks become spaces. */}
      <textarea
        ref={box}
        id={id}
        rows={1}
        value={shown}
        disabled={disabled}
        maxLength={400}
        aria-invalid={invalid || error ? true : undefined}
        aria-describedby={invalid || error ? `${id}-error` : undefined}
        data-esc-scope={draft !== null ? "" : undefined}
        onChange={(e) => {
          setDraft(e.target.value.replace(/[\r\n]+/g, " "));
          setInvalid(null);
        }}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          } else if (e.key === "Escape" && draft !== null) {
            e.preventDefault();
            setDraft(null);
            setInvalid(null);
          }
        }}
        className={cn(
          "-mx-2 block w-[calc(100%+1rem)] resize-none overflow-hidden rounded-control border border-transparent bg-transparent px-2 py-1 text-2xl font-bold text-text",
          "transition-colors duration-150 ease-out hover:border-border focus:border-border-strong",
          (invalid || error) && "border-danger",
        )}
      />
      {(invalid || error) && (
        <p id={`${id}-error`} role="alert" className="text-xs font-semibold text-danger">
          {invalid ?? error}
        </p>
      )}
    </div>
  );
}

function MultiSelect<T extends { id: string }>({
  label,
  options,
  selected,
  summary,
  renderOption,
  onToggle,
  disabled,
  error,
}: {
  label: string;
  options: T[];
  selected: string[];
  summary: ReactNode;
  renderOption: (o: T) => ReactNode;
  onToggle: (id: string, on: boolean) => void;
  disabled: boolean;
  error?: string;
}) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id} error={error}>
      <Menu.Root>
        <Menu.Trigger
          id={id}
          disabled={disabled}
          className={cn(control, "flex items-center justify-between gap-2 text-left data-[state=open]:border-accent")}
        >
          <span className="flex min-w-0 flex-nowrap items-center gap-1 truncate">{summary}</span>
          <ChevronDown aria-hidden className="size-4 shrink-0 text-muted" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content
            align="start"
            sideOffset={4}
            collisionPadding={8}
            className="z-[60] max-h-72 min-w-56 max-w-[min(22rem,var(--radix-dropdown-menu-content-available-width))] overflow-y-auto rounded-card border border-border bg-surface p-1 shadow-card"
          >
            {options.length === 0 && <p className="px-3 py-2 text-sm text-muted">Belum ada pilihan</p>}
            {options.map((o) => {
              const on = selected.includes(o.id);
              return (
                <Menu.CheckboxItem
                  key={o.id}
                  checked={on}
                  onSelect={(e) => e.preventDefault()} // stay open: several can be picked
                  onCheckedChange={(v) => onToggle(o.id, v === true)}
                  className="relative flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-control py-1.5 pl-8 pr-3 text-sm text-text outline-none data-[highlighted]:bg-bg md:min-h-9"
                >
                  <Menu.ItemIndicator className="absolute left-2">
                    <Check aria-hidden className="size-4" />
                  </Menu.ItemIndicator>
                  {renderOption(o)}
                </Menu.CheckboxItem>
              );
            })}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </Field>
  );
}

/**
 * The one-line summary of a multi-select: "Belum ada", or the first value
 * (truncated) and then "+N" whose aria-label and title name the rest.
 */
function Summary<T extends { id: string; name: string }>({ values, noun, render }: { values: T[]; noun: string; render: (v: T) => ReactNode }) {
  if (values.length === 0) return <span className="text-muted">Belum ada</span>;
  const rest = values.slice(1);
  return (
    <>
      <span className="min-w-0 truncate">{render(values[0])}</span>
      {rest.length > 0 && (
        <span
          data-summary-more=""
          role="img"
          aria-label={`dan ${rest.length} ${noun} lain: ${rest.map((v) => v.name).join(", ")}`}
          title={rest.map((v) => v.name).join(", ")}
          className="shrink-0 rounded-chip border border-border bg-bg px-2 text-xs font-semibold text-muted"
        >
          +{rest.length}
        </span>
      )}
    </>
  );
}

const TYPES: ItemType[] = ["task", "bug", "feature"];
const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];

/**
 * A date field that saves once, on blur or Enter (the native input fires a
 * change per typed digit). `check` refuses a value before it is sent; what was
 * typed then stays next to the error.
 */
function DateField({
  label,
  value,
  disabled,
  error,
  check,
  onSave,
}: {
  label: string;
  value: string;
  disabled: boolean;
  error?: string;
  check?: (next: string | null) => string | null;
  onSave: (next: string | null) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const commit = () => {
    if (draft === null || bad) {
      setDraft(null);
      setBad(false);
      return;
    }
    const c = parseDueInput(draft);
    if (!c.ok || c.value === (value || null)) {
      setDraft(null);
      setInvalid(null);
      return;
    }
    const refused = check?.(c.value) ?? null;
    if (refused) {
      setInvalid(refused);
      return;
    }
    setDraft(null);
    setInvalid(null);
    onSave(c.value);
  };
  const shown = invalid ?? error;
  return (
    <Field label={label} htmlFor={id} error={shown} hint={value ? formatDueDate(value) : undefined}>
      <input
        id={id}
        type="date"
        value={draft ?? value}
        disabled={disabled}
        aria-invalid={shown ? true : undefined}
        onChange={(e) => {
          setDraft(e.target.value);
          setBad(e.target.validity.badInput);
          setInvalid(null);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
        }}
        className={cn(control, shown && "border-danger")}
      />
    </Field>
  );
}

/** Type, priority, assignees, labels, start date, due date and estimate: each saves on its own, optimistically. */
export function Fields(props: FieldsProps) {
  return props.readOnly ? <ReadOnlyFields {...props} /> : <EditableFields {...props} />;
}

const NONE = <span className="font-normal text-muted">Belum ada</span>;

/** One read-only field: its label and its value as text. */
function TextField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div data-field className="flex min-w-0 flex-col gap-1">
      <dt className="text-sm font-semibold text-text">{label}</dt>
      <dd className="flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-base text-text">{children}</dd>
    </div>
  );
}

/** The fields of a read-only task, as text (no disabled controls; spec §5.3 "Panel item arsip"). */
function ReadOnlyFields({ item, members, labels, fase2 = false, cycles, modules }: FieldsProps) {
  const cycleName = item.cycle_id ? cycles?.get(item.cycle_id)?.name : undefined;
  const moduleNames = (item.module_ids ?? []).map((id) => modules?.get(id)?.name).filter((n): n is string => !!n);
  const assignees = item.assignee_ids.map((id) => members.find((m) => m.id === id)).filter((m): m is Member => !!m);
  const chosenLabels = item.label_ids.map((id) => labels.find((l) => l.id === id)).filter((l): l is Label => !!l);
  const due = item.due_date ? formatDueDate(item.due_date.slice(0, 10)) : "";
  const start = item.start_date ? formatDueDate(item.start_date) : "";
  const estimate = item.estimate_points ?? null;
  return (
    <dl data-readonly-fields className="grid grid-cols-2 gap-x-4 gap-y-3">
      <TextField label="Tipe">{TYPE_LABEL[item.type]}</TextField>
      <TextField label="Prioritas">{PRIORITY_LABEL[item.priority]}</TextField>
      <TextField label="Penerima tugas">
        {assignees.length === 0
          ? NONE
          : assignees.map((m) => (
              <span key={m.id} className="inline-flex items-center gap-1">
                <Avatar name={m.name} color={m.avatar_color} size="sm" />
                <span>{m.name}</span>
              </span>
            ))}
      </TextField>
      <TextField label="Label">
        {chosenLabels.length === 0
          ? NONE
          : chosenLabels.map((l) => (
              <span key={l.id} className="inline-flex items-center gap-1">
                <span aria-hidden className="size-2.5 rounded-full" style={{ backgroundColor: l.color }} />
                {l.name}
              </span>
            ))}
      </TextField>
      {fase2 && <TextField label="Tanggal mulai">{start || NONE}</TextField>}
      <TextField label="Tenggat">{due || NONE}</TextField>
      {fase2 && cycles && <TextField label="Siklus (sprint)">{cycleName ?? NONE}</TextField>}
      {fase2 && modules && <TextField label="Modul">{moduleNames.length === 0 ? NONE : moduleNames.join(", ")}</TextField>}
      {fase2 && <TextField label="Estimasi">{estimate === null ? NONE : <span className="tabular-nums">{estimate}</span>}</TextField>}
    </dl>
  );
}

function EditableFields({ item, members, labels, current, save, errors, disabled, fase2 = false, locked = false, cycles, modules }: FieldsProps) {
  const typeId = useId();
  const priorityId = useId();
  const due = item.due_date ? item.due_date.slice(0, 10) : "";
  const start = item.start_date ?? "";
  const assignees = item.assignee_ids.map((id) => members.find((m) => m.id === id)).filter((m): m is Member => !!m);
  const chosenLabels = item.label_ids.map((id) => labels.find((l) => l.id === id)).filter((l): l is Label => !!l);
  // Read at commit time: the other date may have changed since this render.
  const latestDue = () => current()?.due_date?.slice(0, 10) ?? null;
  const latestStart = () => current()?.start_date ?? null;

  const toggle = (field: "assignees" | "labels", key: "assignee_ids" | "label_ids", id: string, on: boolean) => {
    const cur = current()?.[key] ?? item[key];
    const next = on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id);
    void save(field, { [key]: next }, { [key]: next });
  };

  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <Field label="Tipe" htmlFor={typeId} error={errors.type}>
        <select
          id={typeId}
          value={item.type}
          disabled={disabled}
          onChange={(e) => void save("type", { type: e.target.value }, { type: e.target.value as ItemType })}
          className={control}
        >
          {TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_LABEL[t]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Prioritas" htmlFor={priorityId} error={errors.priority}>
        <select
          id={priorityId}
          value={item.priority}
          disabled={disabled}
          onChange={(e) => void save("priority", { priority: e.target.value }, { priority: e.target.value as Priority })}
          className={control}
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABEL[p]}
            </option>
          ))}
        </select>
      </Field>
      <MultiSelect
        label="Penerima tugas"
        options={members}
        selected={item.assignee_ids}
        disabled={disabled}
        error={errors.assignees}
        onToggle={(id, on) => toggle("assignees", "assignee_ids", id, on)}
        summary={
          <Summary
            values={assignees}
            noun="penerima tugas"
            render={(m) => (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                <Avatar name={m.name} color={m.avatar_color} size="sm" />
                <span className="truncate text-sm">{m.name}</span>
              </span>
            )}
          />
        }
        renderOption={(m) => (
          <>
            <Avatar name={m.name} color={m.avatar_color} size="sm" />
            <span className="truncate">{m.name}</span>
            <span className="text-xs text-muted">@{m.handle}</span>
          </>
        )}
      />
      <MultiSelect
        label="Label"
        options={labels}
        selected={item.label_ids}
        disabled={disabled}
        error={errors.labels}
        onToggle={(id, on) => toggle("labels", "label_ids", id, on)}
        summary={
          <Summary
            values={chosenLabels}
            noun="label"
            render={(l) => (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1 text-sm">
                <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: l.color }} />
                <span className="truncate">{l.name}</span>
              </span>
            )}
          />
        }
        renderOption={(l) => (
          <>
            <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: l.color }} />
            <span className="truncate">{l.name}</span>
          </>
        )}
      />
      {fase2 && (
        <DateField
          label="Tanggal mulai"
          value={start}
          disabled={disabled || locked}
          error={errors.start_date}
          check={(next) => {
            const d = latestDue();
            return next && d && next > d ? DATES_ERROR : null;
          }}
          onSave={(next) => void save("start_date", { start_date: next }, { start_date: next })}
        />
      )}
      <DateField
        label="Tenggat"
        value={due}
        disabled={disabled}
        error={errors.due_date}
        check={(next) => {
          const st = fase2 ? latestStart() : null;
          return next && st && st > next ? DATES_ERROR : null;
        }}
        onSave={(next) => void save("due_date", { due_date: next }, { due_date: next })}
      />
      {/* --- T32: "Siklus (sprint)" */}
      {fase2 && cycles && !inIntake(item) && <CycleField item={item} cycles={cycles} save={save} error={errors.cycle} disabled={disabled || locked} />}
      {/* --- end T32 */}
      {/* --- T33: "Modul" */}
      {fase2 && modules && <ModulesField item={item} modules={modules} current={current} save={save} error={errors.modules} disabled={disabled || locked} />}
      {/* --- end T33 */}
      {fase2 && (
        <div className="md:col-span-2">
          <EstimateField value={item.estimate_points} save={save} error={errors.estimate_points} disabled={disabled || locked} />
        </div>
      )}
    </div>
  );
}

/**
 * "Siklus (sprint)" (spec §5.7): "Tanpa siklus", the running and the upcoming
 * cycles; an ended cycle only when it is the task's own, disabled (ruling F31).
 */
function CycleField({ item, cycles, save, error, disabled }: { item: Item; cycles: ReadonlyMap<string, Cycle>; save: FieldsProps["save"]; error?: string; disabled: boolean }) {
  const id = useId();
  const today = useTodayWIB();
  const own = item.cycle_id ?? null;
  const options = cycleSelectOptions(cycles.values(), today, own);
  // A cycle deleted meanwhile is not an option: the select reads "Tanpa siklus" until the echo clears it.
  const value = own && options.some((o) => o.value === own) ? own : "";
  return (
    <Field label="Siklus (sprint)" htmlFor={id} error={error}>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          const next = e.target.value || null;
          void save("cycle", { cycle_id: next }, { cycle_id: next });
        }}
        className={control}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

// --- T33
/**
 * "Modul" (spec §5.8): several modules per task, by name. Each tick sends the
 * full set (module_ids), read at click time; an id the store no longer knows
 * (a module deleted meanwhile) is dropped, the api would refuse it as new.
 */
function ModulesField({
  item,
  modules,
  current,
  save,
  error,
  disabled,
}: {
  item: Item;
  modules: ReadonlyMap<string, Module>;
  current: FieldsProps["current"];
  save: FieldsProps["save"];
  error?: string;
  disabled: boolean;
}) {
  const options = sortModules(modules.values());
  const chosen = options.filter((m) => item.module_ids?.includes(m.id));
  return (
    <MultiSelect
      label="Modul"
      options={options}
      selected={item.module_ids ?? []}
      disabled={disabled}
      error={error}
      onToggle={(id, on) => {
        // F3: an absent module_ids is "none", so the latest copy wins even without the key.
        const live = current() ?? item;
        const cur = (live.module_ids ?? []).filter((x) => modules.has(x));
        const next = on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id);
        void save("modules", { module_ids: next }, { module_ids: next });
      }}
      summary={
        <Summary
          values={chosen}
          noun="modul"
          render={(m) => <span className="block truncate rounded-chip border border-border bg-bg px-2 text-sm">{m.name}</span>}
        />
      }
      renderOption={(m) => <span className="truncate">{m.name}</span>}
    />
  );
}
// --- end T33
