"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Archive } from "lucide-react";
import { useState } from "react";
import { ApiError } from "@/lib/api";
import { setProjectArchived } from "@/lib/projectArchive";
import { useUser } from "@/lib/user-context";
import { Button } from "@/components/ui/Button";

/**
 * Shown on every page of an archived project (spec §5.3). Admins restore it
 * here; everyone else can still read it, and the api refuses their writes with
 * its own message (409 project_archived).
 */
export function ProjectArchivedBanner({ projectId }: { projectId: string }) {
  const admin = useUser().role === "admin";
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function restore() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await setProjectArchived(qc, projectId, false);
      // The banner goes away with the project.updated event; nothing else to do.
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Proyek tidak bisa dipulihkan. Coba lagi.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-testid="project-archived-banner"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card border border-warning-fg/30 bg-warning-bg px-4 py-2 text-warning-fg"
    >
      <Archive aria-hidden className="size-5 shrink-0" />
      <p className="min-w-0 flex-1 text-base font-semibold">Proyek ini diarsipkan.</p>
      {!admin && <p className="basis-full text-sm text-warning-fg/90 sm:basis-auto">Task tidak bisa ditambah atau diubah sampai admin memulihkannya.</p>}
      {admin && (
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
