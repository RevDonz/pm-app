"use client";

import { Check } from "lucide-react";
import { useId } from "react";
import { colorName, LABEL_PALETTE } from "@/lib/labelPalette";
import { cn } from "./cn";

/**
 * Label colour: one radio per palette swatch. Each has an accessible name
 * ("Hijau") and the chosen one shows a ring and a check mark. A colour that is
 * not in the palette (older label) is offered as "Warna saat ini" so editing
 * the name never recolours it by accident.
 */
export function ColorPicker({ value, onChange, label = "Warna label" }: { value: string; onChange: (hex: string) => void; label?: string }) {
  const group = useId();
  const inPalette = colorName(value) !== undefined;
  const swatches = inPalette ? LABEL_PALETTE : [...LABEL_PALETTE, { trello: "", name: "Warna saat ini", hex: value }];
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-sm font-semibold">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {swatches.map((c) => {
          const selected = c.hex.toLowerCase() === value.toLowerCase();
          return (
            <label key={c.hex} className="relative inline-flex size-11 cursor-pointer items-center justify-center md:size-9">
              <input
                type="radio"
                name={group}
                aria-label={c.name}
                checked={selected}
                onChange={() => onChange(c.hex)}
                className="peer sr-only"
              />
              <span
                aria-hidden
                style={{ backgroundColor: c.hex }}
                className={cn(
                  "inline-flex size-8 items-center justify-center rounded-full text-white md:size-7",
                  "peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-text",
                  selected && "ring-2 ring-text ring-offset-2 ring-offset-surface",
                )}
              >
                {selected && <Check className="size-4" strokeWidth={3} />}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
