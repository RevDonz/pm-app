"use client";

// The parts both "Bagikan" dialogs have: the switch and the link to copy.

import { Copy } from "lucide-react";
import { useId, type Ref } from "react";
import { copyText } from "@/components/pages/CopyTextButton";
import { Button } from "@/components/ui/Button";

export function PublicSwitch({
  checked,
  locked,
  busy,
  describedBy,
  onChange,
  ref,
}: {
  checked: boolean;
  /** This person may not switch it (or not now). */
  locked: boolean;
  /** A switch is under way. */
  busy: boolean;
  describedBy: string;
  onChange: (on: boolean) => void;
  ref?: Ref<HTMLInputElement>;
}) {
  return (
    <label className={`flex min-h-11 items-center gap-3 ${locked ? "cursor-not-allowed opacity-70" : "cursor-pointer"}`}>
      <input
        type="checkbox"
        role="switch"
        ref={ref}
        checked={checked}
        // Not `disabled` while busy: the switch would lose the keyboard focus on every press.
        disabled={locked}
        aria-disabled={busy || undefined}
        aria-describedby={describedBy}
        onChange={(e) => !busy && onChange(e.target.checked)}
        className="size-5 accent-[var(--color-accent-text)]"
      />
      <span className="font-semibold">Bagikan ke publik</span>
    </label>
  );
}

/** The link, read-only, with "Salin tautan". `copied`: how the last press went (null: not pressed). */
export function PublicLink({ url, copied, onCopied }: { url: string; copied: boolean | null; onCopied: (ok: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <label htmlFor={id} className="sr-only">
        Tautan publik
      </label>
      <input
        id={id}
        readOnly
        value={url}
        onFocus={(e) => e.target.select()}
        className="min-h-11 w-full min-w-0 rounded-control border border-border-strong bg-bg px-3 text-sm text-text md:min-h-9"
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={(e) => void copyText(url, e.currentTarget.parentElement!).then(onCopied)}>
          <Copy aria-hidden className="size-4" />
          Salin tautan
        </Button>
        <p role="status" className="text-sm text-muted">
          {copied === null ? "" : copied ? "Tautan disalin." : "Gagal menyalin tautan. Pilih teksnya lalu salin."}
        </p>
      </div>
    </div>
  );
}
