import type { HTMLAttributes } from "react";
import { cn } from "./cn";

type Tone = "neutral" | "bug" | "feature" | "high" | "accent" | "success" | "warning" | "danger";

const tones: Record<Tone, string> = {
  neutral: "bg-bg text-muted border border-border",
  bug: "bg-chip-bug-bg text-chip-bug-fg",
  feature: "bg-chip-feature-bg text-chip-feature-fg",
  high: "bg-chip-high-bg text-chip-high-fg",
  accent: "bg-accent/15 text-accent-text",
  success: "bg-success-bg text-success",
  warning: "bg-warning-bg text-warning-fg",
  danger: "bg-danger-bg text-danger",
};

export interface ChipProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
}

/** Pill label. Always carry an emoji or text so meaning never relies on colour alone. */
export function Chip({ tone = "neutral", className, ...rest }: ChipProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-chip px-2 py-0.5 text-[11px] font-semibold leading-4",
        tones[tone],
        className,
      )}
      {...rest}
    />
  );
}
