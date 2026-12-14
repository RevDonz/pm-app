"use client";

import { useImperativeHandle, useRef, type Ref } from "react";
import { cn } from "@/components/ui/cn";

/**
 * The dot at the right end of a bar: dragged onto another bar it makes this task block that one. For the mouse
 * only; from the keyboard a dependency is made in the task panel (Relasi), which the bar's hint says.
 */
export function DependencyHandle({ className }: { className: string }) {
  return (
    <span
      aria-hidden
      data-drag="link"
      className={cn("absolute top-1/2 z-[1] hidden size-4 -translate-y-1/2 cursor-crosshair items-center justify-center group-hover:flex [[data-gantt-bar]:focus-visible>&]:flex", className)}
    >
      <span className="size-2.5 rounded-full border-2 border-accent bg-surface" />
    </span>
  );
}

export interface DependencyLineHandle {
  /** From the end of a bar to the pointer, in the timeline's own px; null hides it. */
  draw: (line: { x0: number; y0: number; x: number; y: number } | null) => void;
}

/** The line being drawn. It follows the pointer without rendering anything. */
export function DependencyLine({ ref }: { ref: Ref<DependencyLineHandle> }) {
  const path = useRef<SVGPathElement>(null);
  useImperativeHandle(
    ref,
    () => ({
      draw: (l) => path.current?.setAttribute("d", l ? `M${l.x0} ${l.y0}L${l.x} ${l.y}` : ""),
    }),
    [],
  );
  return (
    <svg aria-hidden data-gantt-link="" width={1} height={1} className="pointer-events-none absolute left-0 top-0 z-[15] overflow-visible">
      <path ref={path} d="" fill="none" strokeWidth={2} strokeDasharray="5 4" strokeLinecap="round" style={{ stroke: "var(--accent)" }} />
    </svg>
  );
}
