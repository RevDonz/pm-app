import { memo } from "react";
import type { Arrow, Viewport } from "@/lib/gantt";

const HEAD = "pm-gantt-head";
const HEAD_CONFLICT = "pm-gantt-head-conflict";

/**
 * The dependency arrows over the drawn window only. Decoration: the bars' names and badges say the same in
 * words. A conflict is thicker as well as red.
 */
export const GanttArrows = memo(function GanttArrows({ arrows, viewport: v }: { arrows: Arrow[]; viewport: Viewport }) {
  if (arrows.length === 0) return null;
  const width = v.right - v.left;
  const height = v.bottom - v.top;
  return (
    <svg
      aria-hidden
      data-gantt-arrows=""
      width={width}
      height={height}
      viewBox={`${v.left} ${v.top} ${width} ${height}`}
      style={{ left: v.left, top: v.top }}
      className="pointer-events-none absolute z-[5]"
    >
      <defs>
        {[HEAD, HEAD_CONFLICT].map((id) => (
          <marker key={id} id={id} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={8} markerHeight={8} markerUnits="userSpaceOnUse" orient="auto">
            <path d="M0 0.5L8 4L0 7.5Z" style={{ fill: id === HEAD ? "var(--border-strong)" : "var(--danger)" }} />
          </marker>
        ))}
      </defs>
      {/* Conflicts are worked out first (the limit); they are drawn last, on top. */}
      {[...arrows].reverse().map((a) => (
        <path
          key={`${a.from}>${a.to}`}
          data-arrow={`${a.from}>${a.to}`}
          data-conflict={a.conflict || undefined}
          d={a.d}
          fill="none"
          strokeLinejoin="round"
          strokeWidth={a.conflict ? 2.5 : 1.5}
          style={{ stroke: a.conflict ? "var(--danger)" : "var(--border-strong)" }}
          markerEnd={`url(#${a.conflict ? HEAD_CONFLICT : HEAD})`}
        />
      ))}
    </svg>
  );
});
