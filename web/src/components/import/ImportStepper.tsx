"use client";

import { Check } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";

/** The five steps every source goes through (spec §5.10.4). */
export const STEPS = ["Berkas", "Status", "Orang", "Opsi", "Tinjau"] as const;

/** "1. Berkas … 5. Tinjau" and the card of the current step. Phones show the step's name and number instead of the row. */
export function ImportStepper({ step, children }: { step: number; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 md:gap-4">
      <p className="text-sm font-semibold text-muted md:hidden">
        Langkah {step + 1} dari {STEPS.length}: <span className="text-accent-text">{STEPS[step]}</span>
      </p>
      <ol aria-label="Langkah impor" className="flex gap-2 text-sm max-md:hidden">
        {STEPS.map((name, i) => (
          <li
            key={name}
            aria-current={i === step ? "step" : undefined}
            className={cn(
              "flex flex-1 items-center gap-1.5 border-t-4 pt-2",
              i === step ? "border-accent-text font-semibold text-accent-text" : i < step ? "border-accent-text/50 text-text" : "border-border text-muted",
            )}
          >
            {i < step && <Check aria-hidden className="size-4 shrink-0 text-accent-text" />}
            {i + 1}. {name}
            {i < step && <span className="sr-only"> (selesai)</span>}
          </li>
        ))}
      </ol>
      <section aria-label={STEPS[step]} className="flex flex-col gap-4 rounded-card border border-border bg-surface p-4">
        {children}
      </section>
    </div>
  );
}

/**
 * A step's heading; it takes focus when the step (or what `focusKey` stands for) changes, so keyboard and
 * screen-reader users start at the new content. Not on the first render of the page.
 */
export function StepHeading({ children, focusKey, skipFocus = false }: { children: ReactNode; focusKey: string; skipFocus?: boolean }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (skipFocus) return;
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView?.({ block: "nearest" });
    // skipFocus only matters when the heading appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);
  return (
    <h2 ref={ref} tabIndex={-1} className="scroll-mt-24 text-lg font-semibold outline-none">
      {children}
    </h2>
  );
}

const linkBase = "inline-flex min-h-11 items-center justify-center rounded-control px-4 text-base font-semibold md:min-h-9";
export const primaryLink = `${linkBase} bg-accent-text text-on-accent hover:brightness-110`;
export const secondaryLink = `${linkBase} border border-border bg-surface hover:bg-bg`;

/**
 * **Kembali** and **Lanjut** (or the step's own action), stuck to the bottom of the screen while the step is
 * longer than it: a mapping of 200 people never hides them. `help` says, in words, why Lanjut is disabled.
 */
export function StepNav({
  onBack,
  backHref,
  backDisabled = false,
  next,
  help,
}: {
  onBack?: () => void;
  backHref?: string;
  backDisabled?: boolean;
  next?: { label: string; onClick: () => void; disabled?: boolean; loading?: boolean };
  help?: ReactNode;
}) {
  return (
    <div
      data-testid="step-nav"
      className="sticky bottom-0 z-10 -mx-4 -mb-4 flex flex-col gap-2 rounded-b-card border-t border-border bg-surface px-4 py-3 max-md:bottom-[var(--sysbar-h,0px)]"
    >
      {help}
      <div className="flex items-center gap-3">
        {backHref ? (
          <Link href={backHref} className={secondaryLink}>
            Kembali
          </Link>
        ) : (
          <Button variant="secondary" onClick={onBack} disabled={backDisabled}>
            Kembali
          </Button>
        )}
        {/* The second click of a double click lands on the next step's button, which may be Impor: ignored. */}
        {next && (
          <Button onClick={(e) => e.detail <= 1 && next.onClick()} disabled={next.disabled} loading={next.loading} className="max-md:flex-1">
            {next.label}
          </Button>
        )}
      </div>
    </div>
  );
}
