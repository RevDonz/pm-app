"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { archivedProjectsKey, projectsKey } from "@/lib/queries";
import type { Project } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";

/** projects.auto_archive_days choices (migration 0016's CHECK); "" is off (null). */
export const AUTO_ARCHIVE_CHOICES: { value: string; label: string }[] = [
  { value: "", label: "Mati (bawaan)" },
  { value: "7", label: "Setelah 7 hari" },
  { value: "14", label: "14 hari" },
  { value: "30", label: "30 hari" },
  { value: "60", label: "60 hari" },
  { value: "90", label: "90 hari" },
];

const HELP =
  "Task berkategori Selesai dan Dibatalkan diarsipkan otomatis setelah sekian hari tanpa perubahan status. Task yang dipulihkan dihitung ulang dari saat dipulihkan.";

const asValue = (days: number | null | undefined) => (days ? String(days) : "");

/**
 * Pengaturan proyek › Arsip otomatis (spec §5.3). Admins pick and save; the
 * others read the setting. Until the admin changes the select it follows the
 * live value (another admin's change arrives as project.updated).
 */
export function AutoArchiveSetting({ project, admin }: { project: Project; admin: boolean }) {
  const qc = useQueryClient();
  const current = asValue(project.auto_archive_days);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = draft ?? current;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const out = await apiFetch<Project>(`/api/projects/${project.id}`, {
        method: "PATCH",
        json: { auto_archive_days: value === "" ? null : Number(value) },
        mutationId: newMutationId(),
      });
      for (const k of [projectsKey, archivedProjectsKey]) qc.setQueryData<Project[]>(k, (cur) => cur?.map((x) => (x.id === out.id ? out : x)));
      setDraft(null); // the live value (project.updated) takes over
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="arsip-otomatis" className="flex flex-col gap-3">
      <h3 id="arsip-otomatis" className="text-lg font-semibold">
        Arsip otomatis
      </h3>
      <p id="arsip-otomatis-bantuan" className="text-sm text-muted">
        {HELP}
      </p>
      {admin ? (
        <form onSubmit={save} className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-labelledby="arsip-otomatis"
              aria-describedby="arsip-otomatis-bantuan"
              value={value}
              onChange={(e) => {
                setDraft(e.target.value);
                setSaved(false);
              }}
              className="min-h-11 min-w-48 rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10"
            >
              {AUTO_ARCHIVE_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
            <Button type="submit" loading={busy} disabled={value === current}>
              Simpan
            </Button>
            {saved && (
              <p role="status" className="text-sm font-semibold text-success">
                Tersimpan
              </p>
            )}
          </div>
          <FormError message={error} />
        </form>
      ) : (
        <p className="rounded-card border border-border bg-surface p-4">{AUTO_ARCHIVE_CHOICES.find((c) => c.value === current)?.label ?? `${current} hari`}</p>
      )}
    </section>
  );
}
