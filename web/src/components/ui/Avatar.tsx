import type { CSSProperties } from "react";
import { cn } from "./cn";

export interface AvatarProps {
  name: string;
  /** Background from the API (`avatar_color`), a palette that passes 4.5:1 with white text. */
  color: string;
  size?: "sm" | "md";
  className?: string;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = Array.from(parts[0])[0] ?? "";
  const last = parts.length > 1 ? (Array.from(parts[parts.length - 1])[0] ?? "") : "";
  return (first + last).toUpperCase();
}

export function Avatar({ name, color, size = "md", className }: AvatarProps) {
  const style: CSSProperties = { backgroundColor: color };
  return (
    <span
      role="img"
      aria-label={name}
      style={style}
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-white",
        size === "sm" ? "size-6 text-xs" : "size-8 text-sm",
        className,
      )}
    >
      <span aria-hidden>{initials(name)}</span>
    </span>
  );
}
