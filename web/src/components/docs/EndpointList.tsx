import type { MouseEvent } from "react";
import type { Operation } from "@/lib/openapi";
import { cn } from "@/components/ui/cn";

export const WEBHOOK_ID = "webhook";

const METHOD_CLASS: Record<string, string> = {
  GET: "bg-chip-feature-bg text-chip-feature-fg",
  POST: "bg-success-bg text-success",
  PATCH: "bg-chip-high-bg text-chip-high-fg",
  DELETE: "bg-chip-bug-bg text-chip-bug-fg",
};

export function MethodBadge({ method }: { method: string }) {
  return (
    <span className={cn("inline-block w-14 shrink-0 rounded-chip py-0.5 text-center font-mono text-xs font-semibold", METHOD_CLASS[method] ?? "bg-surface-muted")}>
      {method}
    </span>
  );
}

/** A plain click selects in place; a modified one (new tab) keeps the link's own behaviour. */
export function selectOnClick(id: string, select: (id: string) => void) {
  return (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    select(id);
  };
}

/** The endpoints per tag, and the webhook guide: the left panel, or the drawer's content. */
export function EndpointList({ groups, selected, onSelect }: { groups: Map<string, Operation[]>; selected: string; onSelect: (id: string) => void }) {
  const row = (id: string) =>
    cn("flex min-h-11 items-center gap-2 rounded-control px-2 py-1 md:min-h-9", selected === id ? "bg-bg font-semibold text-accent-text" : "hover:bg-bg");
  return (
    <nav aria-label="Daftar endpoint" className="flex flex-col gap-4">
      {[...groups].map(([tag, ops]) => (
        <div key={tag} className="flex flex-col gap-0.5">
          <h2 className="px-2 text-xs font-semibold text-muted uppercase">{tag}</h2>
          <ul className="flex flex-col gap-0.5">
            {ops.map((op) => (
              <li key={op.id}>
                <a href={`#${op.id}`} onClick={selectOnClick(op.id, onSelect)} aria-current={selected === op.id ? "true" : undefined} className={row(op.id)}>
                  <MethodBadge method={op.method} />
                  <span className="min-w-0">{op.summary}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <a href={`#${WEBHOOK_ID}`} onClick={selectOnClick(WEBHOOK_ID, onSelect)} aria-current={selected === WEBHOOK_ID ? "true" : undefined} className={row(WEBHOOK_ID)}>
        Webhook
      </a>
    </nav>
  );
}
