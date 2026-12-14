"use client";

import { X } from "lucide-react";
import { useSyncExternalStore, type ReactNode } from "react";
import { dismissGap, failingText, gapDismissed, gapText, ownerLostText, stateChip, statusNote, subscribeGaps, type WebhookDTO } from "@/lib/webhooks";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";

/** What a webhook's buttons ask its page to open; `from` gets the focus back. */
export type WebhookAct = (kind: "detail" | "edit" | "resume" | "rotate" | "delete", webhook: WebhookDTO, from: HTMLElement) => void;

export function WebhookChip({ webhook }: { webhook: WebhookDTO }) {
  const { label, tone } = stateChip(webhook);
  return (
    <Chip tone={tone} className="shrink-0 whitespace-nowrap">
      {label}
    </Chip>
  );
}

/** The retry, pause and error line, in the list and in the detail. */
export function WebhookNote({ webhook: w }: { webhook: WebhookDTO }) {
  const note = statusNote(w);
  if (!note) return null;
  return <p className={cn("text-sm wrap-anywhere", w.state === "active" ? "font-semibold text-warning-fg" : "text-text")}>{note}</p>;
}

/** Failing, owner lost and the gap (spec §5.9.8), in the list and in the detail. The gap closes per device. */
export function WebhookBanners({ webhook: w, act }: { webhook: WebhookDTO; act: WebhookAct }) {
  const gapHidden = useSyncExternalStore(
    subscribeGaps,
    () => gapDismissed(w),
    () => true,
  );
  return (
    <>
      {w.state === "failing" && (
        <Banner
          tone="danger"
          action={
            <Button variant="secondary" onClick={(e) => act("resume", w, e.currentTarget)}>
              Lanjutkan…
            </Button>
          }
        >
          {failingText(w)}
        </Banner>
      )}
      {w.state === "owner_lost" && (
        <Banner
          tone="danger"
          action={
            <Button variant="secondary" onClick={(e) => act("resume", w, e.currentTarget)}>
              Ambil alih dan lanjutkan…
            </Button>
          }
        >
          {ownerLostText(w)}
        </Banner>
      )}
      {w.gap && !gapHidden && (
        <Banner
          tone="warning"
          action={
            <button
              type="button"
              aria-label="Tutup pemberitahuan event yang tidak terkirim"
              onClick={(e) => {
                // This button goes with the banner: the focus stays with its webhook (card or sheet).
                const home = e.currentTarget.closest("li, [role='dialog']");
                home?.querySelector<HTMLElement>("[data-webhook-home], [data-sheet-heading]")?.focus();
                dismissGap(w);
              }}
              className="-my-1 -mr-1 inline-flex size-11 shrink-0 items-center justify-center rounded-control hover:bg-surface/60 md:size-9"
            >
              <X aria-hidden className="size-4" />
            </button>
          }
          inline
        >
          {gapText(w.gap)}
        </Banner>
      )}
    </>
  );
}

function Banner({ tone, action, inline = false, children }: { tone: "danger" | "warning"; action: ReactNode; inline?: boolean; children: ReactNode }) {
  return (
    <div
      data-webhook-banner={tone}
      className={cn(
        "relative flex gap-x-3 gap-y-2 rounded-control px-3 py-2 text-sm",
        inline ? "items-start justify-between" : "flex-wrap items-center",
        tone === "danger" ? "bg-danger-bg text-danger" : "bg-warning-bg text-warning-fg",
      )}
    >
      <p className={cn("min-w-0 wrap-anywhere", !inline && "flex-1 basis-60")}>{children}</p>
      {action}
    </div>
  );
}
