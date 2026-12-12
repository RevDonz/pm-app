import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn";

/**
 * The one "nothing here yet" state (spec §5.0.7, G90): a dashed frame, a muted icon, the text and an
 * optional action (a button or a link).
 */
export function EmptyState({ icon: Icon, text, action, className }: { icon: LucideIcon; text: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center gap-2 rounded-card border border-dashed border-border px-6 py-10 text-center text-base text-muted", className)}>
      <Icon aria-hidden className="size-6 text-muted" />
      <p>{text}</p>
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
