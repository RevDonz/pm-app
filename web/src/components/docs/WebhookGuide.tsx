"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import type { ApiDoc, Schema } from "@/lib/openapi";
import { cn } from "@/components/ui/cn";
import { Markdown } from "./Markdown";
import { SchemaTree } from "./SchemaTree";

/** The Webhook tag's text, then the schemas it names (no operation refers to them). */
export function WebhookGuide({ doc, level }: { doc: ApiDoc; level: 3 | 4 }) {
  const H = `h${level}` as const;
  const text = doc.tags?.find((t) => t.name === "Webhook")?.description ?? "";
  const schemas = Object.entries(doc.components?.schemas ?? {}).filter(([name]) => name.startsWith("Webhook"));
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Markdown source={text} level={level} />
      {schemas.length > 0 && (
        <section className="flex flex-col gap-1">
          <H className="text-base font-semibold">Skema</H>
          {schemas.map(([name, schema]) => (
            <SchemaItem key={name} doc={doc} name={name} schema={schema} />
          ))}
        </section>
      )}
    </div>
  );
}

function SchemaItem({ doc, name, schema }: { doc: ApiDoc; name: string; schema: Schema }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex min-h-11 items-center gap-1 self-start rounded-control pr-2 font-mono text-sm font-semibold hover:bg-bg md:min-h-9"
      >
        <ChevronRight aria-hidden className={cn("size-4", open && "rotate-90")} />
        {name}
      </button>
      {open && <SchemaTree doc={doc} schema={schema} requiredText="selalu ada" />}
    </div>
  );
}
