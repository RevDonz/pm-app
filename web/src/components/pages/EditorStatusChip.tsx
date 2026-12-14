"use client";

import { Check, CloudAlert, CloudOff, Eye, Loader2, RefreshCw, WifiOff, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "@/components/ui/cn";
import type { EditorChip } from "@/lib/collab";

const ICONS: Record<EditorChip["kind"], LucideIcon> = {
  saved: Check,
  saving: Loader2,
  connecting: RefreshCw,
  reconnecting: RefreshCw,
  busy: RefreshCw,
  disconnected: CloudAlert,
  "session-ended": CloudAlert,
  offline: WifiOff,
  read: Eye,
  "collab-off": CloudOff,
};

/**
 * Whether what was typed is stored, and the connection. The only notice about the connection on this route.
 * Everybody sees every change; a screen reader hears a change of state, but not each "Menyimpan…" and
 * "Tersimpan" that typing makes: after a problem it hears that all is well again.
 */
export function EditorStatusChip({ chip }: { chip: EditorChip | null }) {
  const [said, setSaid] = useState<EditorChip | null>(null);
  if (chip !== null && chip.kind !== "saving" && chip.kind !== said?.kind) setSaid(chip);
  const Icon = chip && ICONS[chip.kind];
  return (
    <>
      {chip && Icon && (
        <span
          data-editor-status={chip.kind}
          className={cn(
            "inline-flex min-h-7 items-center gap-1.5 rounded-control px-2 py-1 text-sm font-medium",
            chip.tone === "warning" ? "bg-warning-bg text-warning-fg" : "text-muted",
          )}
        >
          <Icon aria-hidden className={cn("size-4 shrink-0", chip.kind === "saved" && "text-success", chip.kind === "saving" && "animate-spin motion-reduce:animate-none")} />
          {chip.text}
        </span>
      )}
      <span role="status" aria-live="polite" data-editor-announce="" className="sr-only">
        {said?.text}
      </span>
    </>
  );
}
