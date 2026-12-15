"use client";

import { Download, File as FileIcon } from "lucide-react";
import { docHasContent, RichText } from "@/components/item/RichText";
import { formatSize } from "@/lib/attachments";
import { CATEGORY_LABEL } from "@/lib/statuses";
import { sharedFileUrl, type SharedTask } from "@/lib/taskShare";
import { formatDayMonthYear } from "@/lib/wib";

/** A shared task (/s/{token}), for someone without an account: what the api sends, read-only. */
export function SharedTaskView({ token, task }: { token: string; task: SharedTask }) {
  const names = new Map(task.attachments.map((f) => [f.id, f.file_name]));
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
                <span className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-control bg-bg">
                  {f.has_preview ? (
                    // eslint-disable-next-line @next/next/no-img-element -- the api's own thumbnail
                    <img src={sharedFileUrl(token, f.id, true)} alt="" loading="lazy" className="size-full object-cover" />
                  ) : (
                    <FileIcon aria-hidden className="size-5 text-muted" />
                  )}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-sm font-semibold break-words">{f.file_name}</span>
                  <span className="text-xs text-muted">{formatSize(f.size_bytes)}</span>
                </span>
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
    </article>
  );
}
