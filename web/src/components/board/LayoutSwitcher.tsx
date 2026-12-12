"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/Tooltip";
import { LAYOUT_META, type Layout } from "@/lib/layouts";
import { useSingleKeyShortcuts } from "@/lib/shortcuts";
import { useMediaQuery } from "@/lib/useMediaQuery";

/** The tooltip's name of a layout: Tabel says what it is ("Tabel (Spreadsheet)"). */
const TOOLTIP_NAME: Partial<Record<Layout, string>> = { spreadsheet: "Tabel (Spreadsheet)" };
/** Gantt cannot be edited on a phone (spec §5.4). */
const PHONE_GANTT = "Gantt (hanya lihat)";

export interface LayoutSwitcherProps {
  /** The layout on screen. */
  layout: Layout;
  /** The URL of each choice (links: the choice survives a reload and can be shared). */
  hrefFor: (l: Layout) => string;
  /** A plain click calls this instead of navigating (the page writes the URL at once, so a filter typed right after keeps it). */
  onPick?: (l: Layout) => void;
  /** The layouts to offer, in order (the page passes offeredLayouts()). */
  enabled: readonly Layout[];
  /** Phones: Gantt reads "Gantt (hanya lihat)". */
  phoneReadOnlyGantt?: boolean;
}

/**
 * Tata letak (spec §5.1, `nav aria-label="Tata letak"`):
 * - ≥ 1440 px: a segmented control of links, icon + word;
 * - 768–1439 px: icons only (five words would take a third toolbar row at 1280), the word as the accessible
 *   name and a tooltip "{label} · G lalu {KEY}" (without the keys when "Pintasan satu tombol" is off);
 * - < 768 px: one 44 px button with the active layout's icon, opening the "Tata letak" menu of checkable items.
 */
export function LayoutSwitcher({ layout, hrefFor, onPick, enabled, phoneReadOnlyGantt = true }: LayoutSwitcherProps) {
  const phone = useMediaQuery("(max-width: 767px)");
  const wide = useMediaQuery("(min-width: 1440px)");
  const [oneKey] = useSingleKeyShortcuts();
  const router = useRouter();

  if (phone) {
    const Active = LAYOUT_META[layout].Icon;
    const pick = (l: Layout) => (onPick ? onPick(l) : router.replace(hrefFor(l), { scroll: false }));
    return (
      <nav aria-label="Tata letak" className="shrink-0">
        <Menu.Root modal={false}>
          <Menu.Trigger
            aria-label={`Tata letak: ${LAYOUT_META[layout].label}`}
            className="inline-flex size-11 items-center justify-center rounded-control border border-border-strong bg-surface text-text outline-none data-[state=open]:border-accent"
          >
            <Active aria-hidden className="size-5" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content align="end" sideOffset={4} aria-label="Tata letak" aria-labelledby={undefined} className="z-[60] min-w-56 rounded-card border border-border bg-surface p-1 shadow-card">
              <Menu.Label className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-muted">Tata letak</Menu.Label>
              <Menu.RadioGroup value={layout} onValueChange={(v) => pick(v as Layout)}>
                {enabled.map((l) => {
                  const { label, Icon } = LAYOUT_META[l];
                  return (
                    <Menu.RadioItem
                      key={l}
                      value={l}
                      className="relative flex min-h-11 cursor-pointer items-center gap-2 rounded-control py-1.5 pl-8 pr-3 text-base text-text outline-none data-[highlighted]:bg-bg"
                    >
                      <Menu.ItemIndicator className="absolute left-2 inline-flex">
                        <Check aria-hidden className="size-4" />
                      </Menu.ItemIndicator>
                      <Icon aria-hidden className="size-4 text-muted" />
                      {l === "gantt" && phoneReadOnlyGantt ? PHONE_GANTT : label}
                    </Menu.RadioItem>
                  );
                })}
              </Menu.RadioGroup>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      </nav>
    );
  }

  return (
    <nav aria-label="Tata letak" className="inline-flex shrink-0 rounded-control border border-border bg-surface p-0.5">
      {enabled.map((l) => {
        const { label, Icon, chordKey } = LAYOUT_META[l];
        const link = (
          <Link
            key={l}
            href={hrefFor(l)}
            replace
            scroll={false}
            onNavigate={
              onPick &&
              ((e) => {
                e.preventDefault();
                onPick(l);
              })
            }
            aria-current={layout === l ? "page" : undefined}
            className={cn(
              "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-control text-sm font-semibold",
              wide ? "px-3" : "min-w-8 px-2",
              layout === l ? "bg-accent/15 text-accent-text ring-1 ring-inset ring-accent" : "text-muted hover:text-text",
            )}
          >
            <Icon aria-hidden className="size-4" />
            <span className={cn(!wide && "sr-only")}>{label}</span>
          </Link>
        );
        return wide ? (
          link
        ) : (
          <Tooltip key={l} content={`${TOOLTIP_NAME[l] ?? label}${oneKey ? ` · G lalu ${chordKey.toUpperCase()}` : ""}`} side="bottom">
            {link}
          </Tooltip>
        );
      })}
    </nav>
  );
}
