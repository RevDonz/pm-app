import { forwardRef } from "react";
import { cn } from "@/components/ui/cn";
import { MSG_INVALID_LINK, type Banner, type PublicView } from "@/lib/requesterPage";

const CATEGORY_TONE: Record<string, string> = {
  done: "bg-success-bg text-success",
  cancelled: "bg-bg text-muted border border-border",
  awaiting_confirmation: "bg-chip-high-bg text-chip-high-fg",
};

export function StatusPill({ category, name }: { category: string; name: string }) {
  return (
    <span
      aria-label={`Status permintaan: ${name}`}
      className={cn("inline-flex min-h-7 items-center rounded-chip px-3 text-sm font-semibold", CATEGORY_TONE[category] ?? "bg-accent/15 text-accent-text")}
    >
      {name}
    </span>
  );
}

export function InvalidLink() {
  return (
    <section className="rounded-card border border-border bg-surface p-6 text-center shadow-card">
      <h1 className="text-xl font-bold">Tautan tidak berlaku</h1>
      <p className="mt-2 text-base text-muted">{MSG_INVALID_LINK}</p>
    </section>
  );
}

const BANNER_TEXT: Record<Exclude<Banner, null | "answered">, string> = {
  thanks: "Terima kasih! Permintaan Anda ditandai selesai 🎉",
  rejected: "Terima kasih, masukan Anda sudah kami terima.",
  replied: "Balasan Anda sudah terkirim. Terima kasih!",
};

/** The result of the visitor's last action. A polite live region that takes focus when it appears. */
export const ResultBanner = forwardRef<HTMLDivElement, { banner: Banner; status: Pick<PublicView, "status_category" | "status_name"> }>(
  function ResultBanner({ banner, status }, ref) {
    return (
      <div ref={ref} tabIndex={-1} role="status" aria-live="polite" className="outline-offset-4">
        {banner && (
          <div className={cn("rounded-card px-4 py-3 text-base font-semibold", banner === "answered" ? "bg-chip-high-bg text-chip-high-fg" : "bg-success-bg text-success")}>
            {banner === "answered" ? (
              <>
                <p>Konfirmasi ini sudah dijawab.</p>
                <p className="mt-1 font-normal">Status saat ini: {status.status_name}</p>
              </>
            ) : (
              <p>{BANNER_TEXT[banner]}</p>
            )}
          </div>
        )}
      </div>
    );
  },
);

const when = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
const fmt = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : when.format(d);
};

/** Oldest first. Everything is text: a body can never become markup. */
export function Thread({ entries }: { entries: PublicView["thread"] }) {
  if (entries.length === 0) return null;
  const sorted = [...entries].sort((a, b) => a.created_at.localeCompare(b.created_at));
  return (
    <section aria-labelledby="thread-h" className="flex flex-col gap-3">
      <h2 id="thread-h" className="text-lg font-bold">
        Percakapan
      </h2>
      <ol className="flex flex-col gap-3">
        {sorted.map((e, i) => {
          const team = e.kind === "member";
          return (
            <li key={i} className={cn("rounded-card border px-4 py-3", team ? "border-border bg-surface" : "border-transparent bg-accent/10")}>
              <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className="font-semibold">{team ? "Tim developer" : e.author_name}</span>
                <time dateTime={e.created_at} className="text-muted">
                  {fmt(e.created_at)}
                </time>
              </p>
              <p className="mt-1 whitespace-pre-wrap break-words text-base">{e.body_text}</p>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
