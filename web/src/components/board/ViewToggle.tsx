import Link from "next/link";
import { cn } from "@/components/ui/cn";

export type View = "board" | "list";

/**
 * Papan / Daftar. Both are links, so the choice survives a reload and can be
 * shared. With `onPick`, a plain click calls it instead of navigating (the page
 * writes the URL at once, so a filter typed right after the click keeps the view).
 */
export function ViewToggle({ view, hrefFor, onPick }: { view: View; hrefFor: (v: View) => string; onPick?: (v: View) => void }) {
  const items: { v: View; label: string }[] = [
    { v: "board", label: "Papan" },
    { v: "list", label: "Daftar" },
  ];
  return (
    <nav aria-label="Tampilan" className="inline-flex rounded-control border border-border bg-surface p-0.5">
      {items.map(({ v, label }) => (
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
            "inline-flex min-h-11 items-center rounded-control px-3 text-base font-semibold md:min-h-8",
            view === v ? "bg-accent/15 text-accent-text" : "text-muted hover:text-text",
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
