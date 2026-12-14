"use client";

import { useState } from "react";
import { ProgressBar } from "@/components/ui/ProgressBar";
import type { ProjectProgress } from "@/lib/analytics";
import { progressText } from "@/lib/progress";
import { CHART_CARD } from "./ChartCard";

/** Modules listed before "Tampilkan semua": the card sits above the charts. */
const FIRST = 10;

/** The progress of the whole project and of each module, as of now: neither the range nor the filter applies. */
export function ProgressCard({ progress }: { progress: ProjectProgress }) {
  const [all, setAll] = useState(false);
  const { done, total, modules } = progress;
  const shown = all ? modules : modules.slice(0, FIRST);
  return (
    <section aria-labelledby="project-progress" className={CHART_CARD}>
      <div className="flex flex-col gap-0.5">
        <h3 id="project-progress" className="text-base font-semibold text-text">
          Progres
        </h3>
        <p className="text-sm text-muted">Saat ini, seluruh proyek, termasuk arsip. Task yang dibatalkan tidak dihitung; rentang dan filter tidak berlaku.</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="text-lg font-bold tabular-nums text-text">{progressText(done, total)}</p>
        <ProgressBar done={done} total={total} label="Progres proyek" />
      </div>
      {modules.length > 0 && (
        <div className="flex flex-col gap-2">
          <h4 className="text-sm font-semibold text-text">Per modul</h4>
          <ul aria-label="Progres per modul" className="grid grid-cols-1 gap-x-6 gap-y-3 lg:grid-cols-2">
            {shown.map((m) => (
              <li key={m.module_id ?? "none"} className="flex min-w-0 flex-col gap-1">
                <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                  <span className="min-w-0 break-words text-text [overflow-wrap:anywhere]">{m.name}</span>
                  <span className="tabular-nums text-muted">{progressText(m.done, m.total)}</span>
                </span>
                <ProgressBar done={m.done} total={m.total} label={m.module_id === null ? "Progres task tanpa modul" : `Progres modul ${m.name}`} />
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            {modules.some((m) => m.module_id !== null) && <p className="text-xs text-muted">Task dengan beberapa modul dihitung di setiap modul.</p>}
            {modules.length > FIRST && (
              <button
                type="button"
                aria-expanded={all}
                onClick={() => setAll((a) => !a)}
                className="-mx-2 ml-auto inline-flex min-h-11 items-center rounded-control px-2 text-sm font-semibold text-accent-text hover:underline md:min-h-8"
              >
                {all ? "Tampilkan lebih sedikit" : `Tampilkan semua (${modules.length})`}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
