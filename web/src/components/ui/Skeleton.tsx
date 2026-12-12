import { cn } from "./cn";

/** A loading placeholder block (spec §5.0.7): muted, pulsing, still for reduced motion. Size it with `className`. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("rounded-control bg-muted/20 animate-pulse motion-reduce:animate-none", className)} />;
}
