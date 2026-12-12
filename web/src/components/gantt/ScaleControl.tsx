import { cn } from "@/components/ui/cn";
import { GANTT_ZOOMS, type GanttZoom } from "@/lib/gantt";

/** Skala (spec §5.4): Hari · Minggu · Bulan as radios, on phones one 44 px select ("Skala: Minggu"). */
export function ScaleControl({ zoom, onChange, phone }: { zoom: GanttZoom; onChange: (z: GanttZoom) => void; phone: boolean }) {
  if (phone)
    return (
      <select
        aria-label="Skala"
        value={zoom}
        onChange={(e) => onChange(e.target.value as GanttZoom)}
        className="min-h-11 rounded-control border border-border-strong bg-surface px-3 text-base text-text"
      >
        {GANTT_ZOOMS.map((z) => (
          <option key={z.zoom} value={z.zoom}>
            Skala: {z.label}
          </option>
        ))}
      </select>
    );
  return (
    <div role="radiogroup" aria-label="Skala" className="inline-flex shrink-0 rounded-control border border-border bg-surface p-0.5">
      {GANTT_ZOOMS.map((z) => (
        <label
          key={z.zoom}
          className={cn(
            "relative inline-flex min-h-8 cursor-pointer items-center rounded-control px-3 text-sm font-semibold [@media(pointer:coarse)]:min-h-10",
            "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent",
            zoom === z.zoom ? "bg-accent/15 text-accent-text ring-1 ring-inset ring-accent" : "text-muted hover:text-text",
          )}
        >
          <input type="radio" name="gantt-scale" value={z.zoom} checked={zoom === z.zoom} onChange={() => onChange(z.zoom)} className="sr-only" />
          {z.label}
        </label>
      ))}
    </div>
  );
}
