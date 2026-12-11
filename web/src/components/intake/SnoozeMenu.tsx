"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { CalendarDays, ChevronRight, Clock } from "lucide-react";
import { useId, useState } from "react";
import { snoozeBounds, snoozePresets } from "@/lib/intake";
import { formatWeekdayDayMonth } from "@/lib/wib";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";

export const menuItem =
  "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold text-text outline-none data-[highlighted]:bg-bg data-[state=open]:bg-bg md:min-h-9";
export const menuContent = "z-[60] min-w-56 max-w-[min(20rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-1 shadow-card";

/**
 * "Tunda" in the action bar's ⋯ menu: a submenu "Tunda sampai…" with Besok ·
 * Senin depan · 1 bulan lagi (WIB dates, lib/intake snoozePresets, each shown
 * with its day) · Pilih tanggal…. Must sit inside a Menu.Content. `inline`
 * (phones): the same items as a labelled group of that menu, no submenu.
 */
export function SnoozeMenu({ onSnooze, onPickDate, inline = false }: { onSnooze: (until: string) => void; onPickDate: () => void; inline?: boolean }) {
  // Computed when the submenu renders, so a menu left open past midnight is at most one render stale.
  const presets = snoozePresets();
  if (inline) {
    // Phones: a side submenu would run off a 390 px screen; the same choices as a group in the menu itself.
    return (
      <Menu.Group aria-label="Tunda sampai…">
        <Menu.Separator className="my-1 h-px bg-border" />
        <Menu.Label className="flex items-center gap-2 px-3 pb-1 pt-2 text-xs font-semibold text-muted">
          <Clock aria-hidden className="size-3.5" />
          Tunda sampai…
        </Menu.Label>
        {presets.map((p) => (
          <Menu.Item key={p.label} onSelect={() => onSnooze(p.until)} className={menuItem}>
            <span className="flex-1">{p.label}</span>
            <span className="text-xs font-normal tabular-nums text-muted">{formatWeekdayDayMonth(p.until)}</span>
          </Menu.Item>
        ))}
        <Menu.Item onSelect={onPickDate} className={menuItem}>
          <CalendarDays aria-hidden className="size-4 text-muted" />
          Pilih tanggal…
        </Menu.Item>
      </Menu.Group>
    );
  }
  return (
    <Menu.Sub>
      <Menu.SubTrigger className={menuItem}>
        <Clock aria-hidden className="size-4 text-muted" />
        <span className="flex-1">Tunda</span>
        <ChevronRight aria-hidden className="size-4 text-muted" />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent sideOffset={4} collisionPadding={8} className={menuContent} aria-label="Tunda sampai…">
          <Menu.Label className="px-3 pb-1 pt-2 text-xs font-semibold text-muted">Tunda sampai…</Menu.Label>
          {presets.map((p) => (
            <Menu.Item key={p.label} onSelect={() => onSnooze(p.until)} className={menuItem}>
              <span className="flex-1">{p.label}</span>
              <span className="text-xs font-normal tabular-nums text-muted">{formatWeekdayDayMonth(p.until)}</span>
            </Menu.Item>
          ))}
          <Menu.Separator className="my-1 h-px bg-border" />
          <Menu.Item onSelect={onPickDate} className={menuItem}>
            <CalendarDays aria-hidden className="size-4 text-muted" />
            Pilih tanggal…
          </Menu.Item>
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  );
}

/**
 * "Pilih tanggal…": a WIB date after today and at most a year ahead (the
 * api's rule, 422 invalid_snooze "Pilih tanggal setelah hari ini." otherwise,
 * checked here first). `onSnooze` resolves to an error message or null.
 */
export function SnoozeDateDialog({
  itemKey,
  onSnooze,
  onClose,
}: {
  itemKey: string;
  onSnooze: (until: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const id = useId();
  const [{ min, max }] = useState(() => snoozeBounds());
  const [date, setDate] = useState(min);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < min || date > max) {
      setError(date > max ? "Paling lama satu tahun dari hari ini." : "Pilih tanggal setelah hari ini.");
      return;
    }
    setBusy(true);
    setError(null);
    const err = await onSnooze(date);
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()} title="Tunda sampai…" description={`${itemKey} kembali ke Menunggu pada tanggal ini.`}>
      <form
        className="mt-4 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor={id} className="text-sm font-semibold text-text">
            Tanggal
          </label>
          <input
            id={id}
            type="date"
            value={date}
            min={min}
            max={max}
            required
            onChange={(e) => {
              setDate(e.target.value);
              setError(null);
            }}
            className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text hover:border-muted md:min-h-10 md:text-sm"
          />
          {/^\d{4}-\d{2}-\d{2}$/.test(date) && <span className="text-sm text-muted">{formatWeekdayDayMonth(date)}</span>}
        </div>
        <FormError message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Batal
          </Button>
          <Button type="submit" loading={busy}>
            Tunda
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
