import { List, SquareKanban } from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ui/cn";

export type View = "board" | "list";

/**
 * Papan / Daftar. Both are links, so the choice survives a reload and can be
 * shared. With `onPick`, a plain click calls it instead of navigating (the page
 * writes the URL at once, so a filter typed right after the click keeps the view).
 * Below md each choice shows only its icon (the word stays its accessible name).
 */
export function ViewToggle({ view, hrefFor, onPick }: { view: View; hrefFor: (v: View) => string; onPick?: (v: View) => void }) {
  const items: { v: View; label: string; Icon: typeof List }[] = [
    { v: "board", label: "Papan", Icon: SquareKanban },
    { v: "list", label: "Daftar", Icon: List },
  ];
  return (
    <nav aria-label="Papan atau daftar" className="inline-flex shrink-0 rounded-control border border-border bg-surface p-0.5">
      {items.map(({ v, label, Icon }) => (
        <Link
          key={v}
          href={hrefFor(v)}
          replace
          scroll={false}
          onNavigate={
            onPick &&
            ((e) => {
              e.preventDefault();
              onPick(v);
            })
          }
          aria-current={view === v ? "page" : undefined}
          className={cn(
            // Phones: a 44 px icon, so the search box beside it keeps its room; the name is still the word.
            "inline-flex min-h-11 min-w-11 items-center justify-center rounded-control text-base font-semibold md:min-h-8 md:px-3",
            view === v ? "bg-accent/15 text-accent-text" : "text-muted hover:text-text",
          )}
        >
          <Icon aria-hidden className="size-5 md:hidden" />
          <span className="max-md:sr-only">{label}</span>
        </Link>
      ))}
    </nav>
  );
}
