import { Button } from "./Button";
import { cn } from "./cn";

/**
 * The one "could not load" state for a page or section (spec §5.0.7, G90: "… tidak bisa dimuat." + **Coba
 * lagi**): a plain card, the title in semibold text, an optional hint, a secondary retry. Inline failures
 * (attachments, the chart) keep their own smaller form.
 */
export function LoadFailed({
  title,
  hint,
  onRetry,
  busy = false,
  level = 2,
  className,
}: {
  title: string;
  hint?: string;
  onRetry: () => void;
  /** The retry is running: the button shows its spinner. */
  busy?: boolean;
  /** Heading level of the title: 2 for a page or tab, deeper inside a section that has its own heading. */
  level?: 2 | 3 | 4;
  className?: string;
}) {
  const Title = `h${level}` as const;
  return (
    <div role="alert" className={cn("flex flex-col items-center gap-3 rounded-card border border-border bg-surface px-6 py-8 text-center", className)}>
      <Title className="text-base font-semibold text-text">{title}</Title>
      {hint && <p className="text-sm text-muted">{hint}</p>}
      <Button variant="secondary" onClick={onRetry} loading={busy}>
        Coba lagi
      </Button>
    </div>
  );
}
