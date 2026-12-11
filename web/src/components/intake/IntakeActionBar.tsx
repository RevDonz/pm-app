"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Copy, MoreHorizontal, RotateCcw } from "lucide-react";
import type { Item } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { menuContent, menuItem, SnoozeMenu } from "./SnoozeMenu";

export interface IntakeActions {
  onAccept: () => void;
  onDecline: () => void;
  onDuplicate: () => void;
  onSnooze: (until: string) => void;
  onPickDate: () => void;
  onReopen: () => void;
}

/**
 * The intake panel's action bar (spec §5.5): **Terima** · **Tolak** · ⋯
 * (Tandai duplikat, Tunda) for a pending or snoozed request, **Buka lagi** for
 * a declined one. `placement` "top": the split view (≥ 1280 px), above the
 * panel; "bottom": the sheet (< 1280 px), sticky at its foot, clear of the
 * phone's system bar.
 */
export function IntakeActionBar({
  item,
  placement,
  disabled = false,
  reopening = false,
  actions,
}: {
  item: Item;
  placement: "top" | "bottom";
  /** While the board resyncs: nothing can be sent. */
  disabled?: boolean;
  reopening?: boolean;
  actions: IntakeActions;
}) {
  const declined = item.intake_state === "declined";
  const phone = useMediaQuery("(max-width: 767px)");
  return (
    <div
      role="toolbar"
      aria-label={`Saring ${item.key}`}
      data-intake-bar={placement}
      className={cn(
        "z-20 flex shrink-0 flex-wrap items-center gap-2 border-border bg-surface",
        placement === "top"
          ? // The panel body's padding is p-6 pr-14 (the close button): span its full width, keep clear of the button.
            // A sticky box keeps to the scroll container's padding: -top-6 puts it on the edge.
            "sticky -top-6 -ml-6 -mr-14 -mt-6 border-b py-3 pl-6 pr-16"
          : // The body's bottom padding is 1rem (+ the phone's system bar) / 1.5rem: the negative offset lands on the
            // scrollport's foot (just above the system bar on a phone).
            "sticky -bottom-4 -mx-4 -mb-4 mt-auto border-t px-4 py-3 shadow-[0_-4px_12px_-8px_rgb(0_0_0/0.25)] md:-bottom-6 md:-mb-6 md:-ml-6 md:-mr-14 md:px-6",
      )}
    >
      {declined ? (
        <Button variant="secondary" loading={reopening} disabled={disabled} onClick={actions.onReopen} className={cn(placement === "bottom" && "flex-1 md:flex-none")}>
          <RotateCcw aria-hidden className="size-4" />
          Buka lagi
        </Button>
      ) : (
        <>
          <Button disabled={disabled} onClick={actions.onAccept} className={cn(placement === "bottom" && "flex-1 md:flex-none")}>
            Terima
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={actions.onDecline} className={cn(placement === "bottom" && "flex-1 md:flex-none")}>
            Tolak
          </Button>
          <Menu.Root modal={false}>
            <Menu.Trigger
              disabled={disabled}
              aria-label={`Aksi lain untuk permintaan ${item.key}`}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-control border border-border bg-surface text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text disabled:opacity-50 md:size-9"
            >
              <MoreHorizontal aria-hidden className="size-4" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content align="end" side={placement === "bottom" ? "top" : "bottom"} sideOffset={4} collisionPadding={8} className={menuContent}>
                <Menu.Item onSelect={actions.onDuplicate} className={menuItem}>
                  <Copy aria-hidden className="size-4 text-muted" />
                  Tandai duplikat…
                </Menu.Item>
                <SnoozeMenu onSnooze={actions.onSnooze} onPickDate={actions.onPickDate} inline={phone} />
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </>
      )}
    </div>
  );
}
