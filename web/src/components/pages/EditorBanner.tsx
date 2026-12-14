"use client";

import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import type { EditorBanner as Banner } from "@/lib/collab";
import { CopyTextButton } from "./CopyTextButton";

/** Where a reload can help: the server has the last good state, this tab's document is the problem. */
const RELOAD: Partial<Record<Banner["kind"], true>> = { rejected: true, "too-large": true, schema: true, refused: true };

/** Why the text is not being stored, and what to do: copy it, and reload where that helps. */
export function EditorBanner({ banner, text }: { banner: Banner; text: () => string }) {
  return (
    <div
      data-editor-banner={banner.kind}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-current/20 px-3 py-2",
        banner.tone === "danger" ? "bg-danger-bg text-danger" : "bg-warning-bg text-warning-fg",
      )}
    >
      <p role={banner.tone === "danger" ? "alert" : "status"} className="min-w-48 flex-1 text-sm font-semibold">
        {banner.text}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <CopyTextButton text={text} />
        {RELOAD[banner.kind] && (
          <Button variant="secondary" onClick={() => window.location.reload()}>
            Muat ulang
          </Button>
        )}
      </div>
    </div>
  );
}
