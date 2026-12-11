import { Button } from "./Button";
import { cn } from "./cn";

/**
 * The one "could not load" state for a page or section (spec §5: "… tidak bisa dimuat." + **Coba lagi**):
 * a plain card, the message in semibold text, a secondary retry. Inline failures (attachments, the chart)
 * keep their own smaller form.
 */
export function LoadFailed({ text, onRetry, busy = false, className }: { text: string; onRetry: () => void; busy?: boolean; className?: string }) {
  return (
    <div role="alert" className={cn("flex flex-col items-center gap-3 rounded-card border border-border bg-surface px-6 py-8 text-center", className)}>
      <p className="text-base font-semibold text-text">{text}</p>
      <Button variant="secondary" onClick={onRetry} loading={busy}>
        Coba lagi
      </Button>
    </div>
  );
}
