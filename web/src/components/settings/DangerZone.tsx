"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Archive } from "lucide-react";
import { useState } from "react";
import { ApiError } from "@/lib/api";
import { setProjectArchived } from "@/lib/projectArchive";
import type { Project } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Terjadi kesalahan. Coba lagi.");

/**
 * Pengaturan proyek › Zona berbahaya (admins, spec §5.3): archive the project
 * behind a confirmation, or restore it while it is archived. The confirmation
 * is a centred modal on phones too, like the app's other confirmations.
 */
export function DangerZone({ project }: { project: Project }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archived = !!project.archived_at;

  async function run(to: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await setProjectArchived(qc, project.id, to);
      setOpen(false);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="zona-berbahaya" className="flex flex-col gap-3">
      <h3 id="zona-berbahaya" className="text-lg font-semibold text-danger">
        Zona berbahaya
      </h3>
      <div className="flex flex-wrap items-center gap-3 rounded-card border border-danger/40 bg-surface p-4">
        {archived ? (
          <>
            <div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
              <p className="font-semibold">Proyek ini sedang diarsipkan</p>
              <p className="text-sm text-muted">Pulihkan agar proyek muncul lagi di sidebar dan bisa diubah.</p>
            </div>
            <Button variant="secondary" onClick={() => void run(false)} loading={busy}>
              Pulihkan proyek
            </Button>
          </>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
              <p className="font-semibold">Arsipkan proyek</p>
              <p className="text-sm text-muted">Proyek disembunyikan dari sidebar dan tidak bisa diubah sampai dipulihkan.</p>
            </div>
            <Button
              variant="secondary"
              onClick={() => {
                setError(null);
                setOpen(true);
              }}
            >
              <Archive aria-hidden className="size-4" />
              Arsipkan proyek
            </Button>
          </>
        )}
        {!open && (
          <div className="basis-full empty:hidden">
            <FormError message={error} />
          </div>
        )}
      </div>

      <Dialog
        open={open}
        onOpenChange={(o) => !busy && setOpen(o)}
        title={`Arsipkan proyek ${project.name}?`}
        description="Proyek disembunyikan dari sidebar dan tidak bisa diubah. Pemohon tetap bisa membalas lewat tautannya. Admin bisa memulihkannya kapan saja."
      >
        <div className="mt-4 flex flex-col gap-3">
          <FormError message={error} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>
              Batal
            </Button>
            <Button variant="danger" onClick={() => void run(true)} loading={busy}>
              Arsipkan proyek
            </Button>
          </div>
        </div>
      </Dialog>
    </section>
  );
}
