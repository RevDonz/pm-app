import { cn } from "./cn";

/**
 * A loading placeholder block (spec §5.0.7): muted, pulsing, still for reduced motion. Size and round it with
 * `className` (e.g. "h-4 w-24 rounded-control"); there is no default radius because cn() does not merge
 * Tailwind classes.
 */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("bg-muted/20 animate-pulse motion-reduce:animate-none", className)} />;
}
