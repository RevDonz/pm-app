"use client";

import { ChevronLeft, ChevronRight, Download, File as FileIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { docHasContent, RichText } from "@/components/item/RichText";
import { Dialog } from "@/components/ui/Dialog";
import { formatSize } from "@/lib/attachments";
import { CATEGORY_LABEL } from "@/lib/statuses";
import { sharedFileUrl, type SharedTask } from "@/lib/taskShare";
import { formatDayMonthYear } from "@/lib/wib";

/** A shared task (/s/{token}), for someone without an account: what the api sends, read-only. */
export function SharedTaskView({ token, task }: { token: string; task: SharedTask }) {
  const names = new Map(task.attachments.map((f) => [f.id, f.file_name]));
  // Only what the api could draw itself (a raster picture it decoded), as inside the app.
  const pictures = task.attachments.filter((f) => f.has_preview);
  const [viewing, setViewing] = useState<number | null>(null);
  return (
    <article className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
      <header className="flex flex-col gap-2">
        <p className="text-sm font-semibold text-muted">{task.key}</p>
        <h1 className="text-2xl font-bold">{task.title}</h1>
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <div className="flex gap-1.5">
            <dt className="text-muted">Status:</dt>
            <dd className="font-semibold">{CATEGORY_LABEL[task.status]}</dd>
          </div>
          {task.due_date && (
            <div className="flex gap-1.5">
              <dt className="text-muted">Tenggat:</dt>
              <dd className="font-semibold">{formatDayMonthYear(task.due_date)}</dd>
            </div>
          )}
        </dl>
        {task.subtasks && (
          <p className="text-sm">
            Progres subtask: {task.subtasks.done} dari {task.subtasks.total} selesai
          </p>
        )}
      </header>
      {task.description && docHasContent(task.description) ? (
        <div className="[&>div]:text-base">
          <RichText
            doc={task.description}
            image={(id) => (
              // eslint-disable-next-line @next/next/no-img-element -- next/image cannot fetch through the link's route
              <img src={sharedFileUrl(token, id)} alt={names.get(id) ?? ""} loading="lazy" className="my-2 h-auto max-w-full rounded-control" />
            )}
          />
        </div>
      ) : (
        <p className="text-muted">Tidak ada deskripsi.</p>
      )}
      {task.attachments.length > 0 && (
        <section className="flex min-w-0 flex-col gap-2">
          <h2 className="text-lg font-bold">Lampiran</h2>
          <ul className="flex flex-col divide-y divide-border rounded-card border border-border bg-surface">
            {task.attachments.map((f) => (
              <li key={f.id} className="flex min-w-0 items-center gap-3 p-3">
                {f.has_preview ? (
                  <button type="button" aria-label={`Lihat ${f.file_name}`} onClick={() => setViewing(pictures.indexOf(f))} className="flex min-w-0 flex-1 items-center gap-3 rounded-control text-left hover:bg-bg">
                    <span className="flex size-14 shrink-0 cursor-zoom-in items-center justify-center overflow-hidden rounded-control bg-bg">
                      {/* eslint-disable-next-line @next/next/no-img-element -- the api's own thumbnail */}
                      <img src={sharedFileUrl(token, f.id, true)} alt="" loading="lazy" className="size-full object-cover" />
                    </span>
                    <FileText name={f.file_name} size={f.size_bytes} />
                  </button>
                ) : (
                  <span className="flex min-w-0 flex-1 items-center gap-3">
                    <span className="flex size-14 shrink-0 items-center justify-center rounded-control bg-bg">
                      <FileIcon aria-hidden className="size-5 text-muted" />
                    </span>
                    <FileText name={f.file_name} size={f.size_bytes} />
                  </span>
                )}
                <a
                  href={sharedFileUrl(token, f.id)}
                  download={f.file_name}
                  aria-label={`Unduh ${f.file_name}`}
                  className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-control px-3 text-sm font-semibold text-accent-text hover:bg-bg md:min-h-9"
                >
                  <Download aria-hidden className="size-4" />
                  Unduh
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {viewing !== null && pictures[viewing] && <Viewer token={token} pictures={pictures} at={viewing} onMove={setViewing} onClose={() => setViewing(null)} />}
    </article>
  );
}

function FileText({ name, size }: { name: string; size: number }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-sm font-semibold break-words">{name}</span>
      <span className="text-xs text-muted">{formatSize(size)}</span>
    </span>
  );
}

const STEP = "inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text";

/** One picture large; ← and → (buttons and keys) go round the others, Esc closes. */
function Viewer({ token, pictures, at, onMove, onClose }: { token: string; pictures: SharedTask["attachments"]; at: number; onMove: (at: number) => void; onClose: () => void }) {
  const f = pictures[at];
  const move = (by: number) => onMove((at + by + pictures.length) % pictures.length);
  // On the window: the focus may be on the dialog's × as well as on the arrows.
  useEffect(() => {
    if (pictures.length < 2) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") onMove((at - 1 + pictures.length) % pictures.length);
      else if (e.key === "ArrowRight") onMove((at + 1) % pictures.length);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [at, pictures.length, onMove]);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={f.file_name} className="max-w-[min(64rem,calc(100vw-1.5rem))]!">
      <div className="mt-3 flex min-w-0 flex-col gap-2">
        {/* eslint-disable-next-line @next/next/no-img-element -- next/image cannot fetch through the link's route */}
        <img key={f.id} src={sharedFileUrl(token, f.id)} alt={f.file_name} className="max-h-[65dvh] w-full rounded-control bg-bg object-contain" />
        <div className="flex items-center justify-between gap-2">
          {pictures.length > 1 ? (
            <div className="flex items-center gap-1">
              <button type="button" aria-label="Gambar sebelumnya" onClick={() => move(-1)} className={STEP}>
                <ChevronLeft aria-hidden className="size-5" />
              </button>
              <span className="text-sm tabular-nums text-muted">
                {at + 1} / {pictures.length}
              </span>
              <button type="button" aria-label="Gambar berikutnya" onClick={() => move(1)} className={STEP}>
                <ChevronRight aria-hidden className="size-5" />
              </button>
            </div>
          ) : (
            <span />
          )}
          <a href={sharedFileUrl(token, f.id)} download={f.file_name} className="inline-flex min-h-11 items-center gap-1.5 rounded-control px-3 text-sm font-semibold text-accent-text hover:bg-bg">
            <Download aria-hidden className="size-4" />
            Unduh
          </a>
        </div>
      </div>
    </Dialog>
  );
}
