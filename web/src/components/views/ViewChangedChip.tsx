"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import type { SavedView } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import { viewErrorText } from "./useSavedViews";

const item =
  "flex min-h-11 cursor-pointer flex-col justify-center rounded-control px-3 py-1.5 text-sm outline-none data-[disabled]:cursor-default data-[disabled]:opacity-50 data-[highlighted]:bg-bg md:min-h-9";

export interface ViewChangedChipProps {
  view: SavedView;
  /** Shared views are writable (not in an archived project). Personal views are always the user's own. */
  canWriteShared: boolean;
  onSaveChanges: () => Promise<unknown>;
  onSaveAs: () => void;
  onRevert: () => void;
  /** Phone sheet: 44 px. */
  large?: boolean;
}

/**
 * "Diubah": the filter, the sort or Papan/Daftar no longer match the view in
 * use. Simpan perubahan (the owner of a personal view; any writer of a shared
 * one, who is told it changes for everyone) · Simpan sebagai tampilan baru ·
 * Kembalikan.
 */
export function ViewChangedChip({ view, canWriteShared, onSaveChanges, onSaveAs, onRevert, large = false }: ViewChangedChipProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shared = view.scope === "shared";
  const canSave = !shared || canWriteShared;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSaveChanges();
    } catch (err) {
      setError(viewErrorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className={cn("inline-flex items-center gap-2", large && "shrink-0")}>
      <Menu.Root>
        <Menu.Trigger
          aria-label={`Tampilan ${view.name} diubah`}
          aria-busy={busy || undefined}
          className={cn(
            "inline-flex items-center gap-1 rounded-chip border border-dashed border-accent bg-accent/10 px-2.5 text-xs font-semibold text-accent-text",
            "data-[state=open]:border-solid",
            large ? "min-h-11" : "min-h-8",
          )}
        >
          Diubah
          <ChevronDown aria-hidden className="size-3.5" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content align="start" sideOffset={4} className="z-[60] w-72 rounded-card border border-border bg-surface p-1 shadow-card">
            <Menu.Item className={item} disabled={!canSave || busy} onSelect={() => void save()}>
              <span className="font-semibold">Simpan perubahan</span>
              {shared && canSave && <span className="text-xs text-muted">Perubahan berlaku untuk semua anggota.</span>}
              {shared && !canSave && <span className="text-xs text-muted">Proyek diarsipkan: tampilan bersama tidak bisa diubah.</span>}
            </Menu.Item>
            <Menu.Item className={item} onSelect={() => setTimeout(onSaveAs, 0)}>
              <span className="font-semibold">Simpan sebagai tampilan baru</span>
            </Menu.Item>
            <Menu.Item className={item} onSelect={onRevert}>
              <span className="font-semibold">Kembalikan</span>
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
      {error && (
        <span role="alert" className="text-sm font-semibold text-danger">
          {error}
        </span>
      )}
    </span>
  );
}
