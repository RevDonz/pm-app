"use client";

// How an import ends, or does not: running, UNCERTAIN, the result, and the list of warnings. Shared by Trello,
// Jira and Linear.

import { CircleAlert, CircleCheck, ClipboardCopy } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { num, rowsText, warningGroups, warningsCount, warningsText, type ImportWarning } from "@/lib/csvImport";
import { RUNNING, UNCERTAIN } from "@/lib/importRun";
import { useNow } from "@/lib/useNow";
import { primaryLink, StepHeading } from "./ImportStepper";

/** Longer than the largest import normally takes: say that nothing has been heard yet. */
const SLOW_AFTER_S = 45;

/**
 * The api reports nothing until the import is over (one transaction), so there is no percentage to show: an
 * indeterminate bar and the time that really passed.
 */
export function Running({ since }: { since: number }) {
  const now = useNow(1_000);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <div className="flex flex-col gap-3 py-4">
      <StepHeading focusKey="running">{RUNNING}</StepHeading>
      <div role="progressbar" aria-label="Mengimpor" className="h-2 overflow-hidden rounded-full bg-border">
        <div className="h-full w-1/3 rounded-full bg-accent-text motion-safe:animate-import-bar motion-reduce:w-full motion-reduce:opacity-60" />
      </div>
      <p className="text-sm text-muted">
        <span className="tabular-nums">Sudah berjalan {s < 60 ? `${s} detik` : `${Math.floor(s / 60)} menit ${s % 60} detik`}.</span> Semua task masuk sekaligus di akhir, jadi papan
        belum berubah sampai impor selesai.
      </p>
      <p role="status" className="text-sm font-semibold empty:hidden">
        {s >= SLOW_AFTER_S && "Belum ada jawaban dari server. Tunggu dulu, jangan mengimpor dari tab lain."}
      </p>
    </div>
  );
}

/** UNCERTAIN (spec §5.10.4): the answer was lost. `note`: what else the user needs to know. */
export function Uncertain({ boardHref, onAgain, onOpenBoard, note, children }: { boardHref: string; onAgain: () => void; onOpenBoard?: () => void; note?: ReactNode; children?: ReactNode }) {
  return (
    <div data-testid="import-uncertain" className="flex flex-col gap-3 rounded-card border border-warning-fg/30 bg-warning-bg p-4 text-warning-fg">
      <div className="flex items-start gap-3">
        <CircleAlert aria-hidden className="mt-0.5 size-5 shrink-0" />
        <div className="flex min-w-0 flex-col gap-1">
          <p role="alert" className="font-semibold">
            {UNCERTAIN}
          </p>
          {note && <p className="text-sm">{note}</p>}
        </div>
      </div>
      {children}
      <div className="flex flex-wrap gap-3">
        <Link href={boardHref} onClick={onOpenBoard} className={primaryLink}>
          Buka papan
        </Link>
        <Button variant="secondary" onClick={onAgain}>
          Impor lagi
        </Button>
      </div>
    </div>
  );
}

/** Nothing to import, or imported: the sentence, details, warnings, **Buka papan**. */
export function Finished({
  text,
  details = [],
  warnings = [],
  boardHref,
  onAnother,
}: {
  text: string;
  details?: ReactNode[];
  warnings?: ImportWarning[];
  boardHref: string;
  onAnother: () => void;
}) {
  return (
    <section aria-label="Hasil impor" className="flex flex-col gap-4 rounded-card border border-border bg-surface p-4">
      <div className="flex items-center gap-2">
        <CircleCheck aria-hidden className="size-5 shrink-0 text-success" />
        <StepHeading focusKey="done">Impor selesai</StepHeading>
      </div>
      <div className="flex flex-col gap-1">
        <p role="status" data-testid="import-result" className="text-base font-semibold">
          {text}
        </p>
        {details.map((d, i) => (
          <p key={i} className="text-sm text-muted">
            {d}
          </p>
        ))}
      </div>
      <Warnings warnings={warnings} open />
      <div className="flex flex-wrap gap-3">
        <Link href={boardHref} className={primaryLink}>
          Buka papan
        </Link>
        <Button variant="secondary" onClick={onAnother}>
          Impor berkas lain
        </Button>
      </div>
    </section>
  );
}

/** Every warning, most important first, equal ones on one line with their rows; foldable, and copyable as text. */
export function Warnings({ warnings, open = false }: { warnings: ImportWarning[]; open?: boolean }) {
  const [copied, setCopied] = useState<string | null>(null);
  if (warnings.length === 0) return null;
  async function copy() {
    try {
      await navigator.clipboard.writeText(warningsText(warnings));
      setCopied("Peringatan disalin.");
    } catch {
      setCopied("Gagal menyalin. Pilih teks di daftar lalu salin sendiri.");
    }
  }
  return (
    <details open={open} data-testid="import-warnings" className="group rounded-control border border-border">
      <summary className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 font-semibold hover:bg-bg [&::-webkit-details-marker]:hidden">
        <CircleAlert aria-hidden className="size-4 shrink-0 text-warning-fg" />
        {warningsCount(warnings)}
        <span className="ml-auto text-sm font-normal text-muted underline underline-offset-2 group-open:hidden">Lihat</span>
        <span className="ml-auto hidden text-sm font-normal text-muted underline underline-offset-2 group-open:inline">Tutup</span>
      </summary>
      <div className="flex flex-col gap-3 border-t border-border p-3">
        <ul className="flex flex-col gap-2 text-sm">
          {warningGroups(warnings).map((g) => (
            <li key={`${g.code}|${g.message}`} className="[overflow-wrap:anywhere]">
              {g.message}
              {g.rows.length > 0 && <span className="block text-muted">{g.rows.length > 1 ? `${num(g.rows.length)} kali, ${rowsText(g)}` : `Baris ${g.rows[0]}`}</span>}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => void copy()}>
            <ClipboardCopy aria-hidden className="size-4" />
            Salin peringatan
          </Button>
          <p role="status" className="text-sm text-muted">
            {copied}
          </p>
        </div>
      </div>
    </details>
  );
}

