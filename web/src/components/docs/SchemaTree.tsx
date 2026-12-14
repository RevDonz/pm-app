"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { describeSchema, type ApiDoc, type Schema, type SchemaView } from "@/lib/openapi";
import { cn } from "@/components/ui/cn";

interface TreeProps {
  doc: ApiDoc;
  /** "wajib" in a request body, "selalu ada" in an answer. */
  requiredText: string;
}

/** A schema as a tree of fields: the first level is open, deeper ones unfold. */
export function SchemaTree({ doc, schema, requiredText }: TreeProps & { schema: Schema }) {
  const view = describeSchema(doc, schema);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="font-mono text-xs text-muted">
        {view.type}
        {view.nullable && " | null"}
      </p>
      <Details view={view} />
      {view.children.length > 0 && <Fields doc={doc} requiredText={requiredText} view={view} seen={view.ref ? [view.ref] : []} />}
    </div>
  );
}

function Details({ view }: { view: SchemaView }) {
  return (
    <>
      {view.description && <p className="text-sm text-muted">{view.description}</p>}
      {view.notes.map((n) => (
        <p key={n} className="text-sm text-muted break-words">
          {n}
        </p>
      ))}
    </>
  );
}

function Fields({ doc, requiredText, view, seen }: TreeProps & { view: SchemaView; seen: string[] }) {
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-border border-l border-border pl-3">
      {view.children.map((c) => (
        <Field key={c.name} doc={doc} requiredText={requiredText} name={c.name} required={c.required} schema={c.schema} seen={seen} />
      ))}
    </ul>
  );
}

function Field({ doc, requiredText, name, required, schema, seen }: TreeProps & { name: string; required: boolean; schema: Schema; seen: string[] }) {
  const [open, setOpen] = useState(false);
  const view = describeSchema(doc, schema);
  const repeats = view.ref !== null && seen.includes(view.ref);
  const unfolds = view.children.length > 0 && !repeats;
  return (
    <li className="flex min-w-0 flex-col gap-1 py-1.5">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-mono text-sm font-semibold break-all">{name}</span>
        <span className="font-mono text-xs text-muted">
          {view.type}
          {view.nullable && " | null"}
        </span>
        {required && <span className="text-xs font-semibold text-accent-text">{requiredText}</span>}
      </p>
      <Details view={view} />
      {unfolds && (
        <>
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? "Sembunyikan isi" : "Lihat isi"} ${name}`}
            onClick={() => setOpen(!open)}
            className="inline-flex min-h-11 items-center gap-1 self-start rounded-control pr-2 text-sm font-semibold text-accent-text hover:bg-bg md:min-h-8"
          >
            <ChevronRight aria-hidden className={cn("size-4", open && "rotate-90")} />
            {open ? "Sembunyikan isi" : "Lihat isi"}
          </button>
          {open && <Fields doc={doc} requiredText={requiredText} view={view} seen={view.ref ? [...seen, view.ref] : seen} />}
        </>
      )}
    </li>
  );
}
