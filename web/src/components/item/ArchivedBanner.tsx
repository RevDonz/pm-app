"use client";

import { Archive } from "lucide-react";
import { useState } from "react";
import { archivedOn, unarchiveItem } from "@/lib/archive";
import { formatDayMonthYear } from "@/lib/wib";
import { Button } from "@/components/ui/Button";

/**
 * Top of the read-only panel (spec §5.3). An archived task: "Task ini
 * diarsipkan pada 3 Des 2026." + Pulihkan (the item.created echo then puts it
 * back on the board and the panel becomes editable). A task of an archived
 * project: "Proyek ini diarsipkan." with no button (only an admin restores the
 * project, from its own banner).
 */
export function ArchivedBanner({ itemId, archivedAt, projectArchived }: { itemId: string; archivedAt: string | null | undefined; projectArchived: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const day = archivedOn(archivedAt);
  // An archived task of an archived project cannot be restored until the project is (409 project_archived).
  const restorable = !!archivedAt && !projectArchived;

  async function restore() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await unarchiveItem(itemId);
    // Success: the echo swaps this read-only copy for the live one; nothing else to do.
    if (!res.ok) setError(res.message);
    setBusy(false);
  }

  return (
    <div data-archived-banner className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-warning-fg/30 bg-warning-bg px-4 py-2 text-warning-fg">
      <Archive aria-hidden className="size-5 shrink-0" />
      <p className="min-w-0 flex-1 text-sm font-semibold md:text-base">
        {archivedAt ? (day ? `Task ini diarsipkan pada ${formatDayMonthYear(day)}.` : "Task ini diarsipkan.") : "Proyek ini diarsipkan."}
      </p>
      {restorable && (
        <Button variant="secondary" onClick={() => void restore()} loading={busy} className="shrink-0">
          Pulihkan
        </Button>
      )}
      {error && (
        <p role="alert" className="basis-full text-sm font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
