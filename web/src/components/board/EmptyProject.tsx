"use client";

import { Button } from "@/components/ui/Button";

/**
 * Shown once, centred, when the whole project has no task yet (instead of one box per column).
 * `readOnly` (an archived project): no button and no typing hints, since nothing can be added.
 */
export function EmptyProject({ onAdd, readOnly = false }: { onAdd: () => void; readOnly?: boolean }) {
  return (
    <section
      aria-labelledby="empty-project-title"
      className="mx-auto flex w-full max-w-md flex-col items-center gap-3 rounded-card border border-dashed border-border-strong bg-surface px-6 py-8 text-center"
    >
      <h2 id="empty-project-title" className="text-lg font-bold">
        Belum ada task
      </h2>
      {!readOnly && (
        <>
          <p className="text-base text-text">
            Ketik judul lalu tekan Enter untuk mulai.
            <span className="[@media(hover:none)]:hidden"> Tekan N kapan saja untuk langsung mengetik.</span>
          </p>
          <p className="text-sm text-muted">Token cepat: !bug !fitur @nama #tinggi req:email</p>
          <Button onClick={onAdd}>Tambah task pertama</Button>
        </>
      )}
    </section>
  );
}
