import { forwardRef } from "react";
import { cn } from "@/components/ui/cn";
import { MSG_INVALID_LINK, MSG_REJECTED, statusLabel, type Banner, type PublicView } from "@/lib/requesterPage";

const CATEGORY_TONE: Record<string, string> = {
  done: "bg-success-bg text-success",
  cancelled: "bg-bg text-muted border border-border",
  awaiting_confirmation: "bg-chip-high-bg text-chip-high-fg",
};

export function StatusPill({ category, label: given }: { category: string; label?: string }) {
  const label = given ?? statusLabel(category);
  return (
    <span
      aria-label={`Status permintaan: ${label}`}
      className={cn("inline-flex min-h-8 items-center rounded-chip px-3 text-base font-semibold", CATEGORY_TONE[category] ?? "bg-accent/15 text-accent-text")}
    >
      {label}
    </span>
  );
}

export function InvalidLink() {
  return (
    <section className="rounded-card border border-border bg-surface p-6 text-center shadow-card">
      <h1 className="text-xl font-bold">Tautan tidak berlaku</h1>
      <p className="mt-2 text-lg text-muted">{MSG_INVALID_LINK}</p>
    </section>
  );
}

const BANNER_TEXT: Record<Exclude<Banner, null | "answered">, string> = {
  thanks: "Terima kasih! Permintaan Anda ditandai selesai 🎉",
  rejected: MSG_REJECTED,
  replied: "Balasan Anda sudah terkirim. Terima kasih!",
  recorded: "Terima kasih! Konfirmasi Anda sudah dicatat.",
};

/** The result of the visitor's last action. A polite live region that takes focus when it appears. */
export const ResultBanner = forwardRef<HTMLDivElement, { banner: Banner; status: Pick<PublicView, "status_category"> }>(
  function ResultBanner({ banner, status }, ref) {
    return (
      <div ref={ref} tabIndex={-1} role="status" aria-live="polite" className="outline-offset-4 empty:hidden">
        {banner && (
          <div className={cn("rounded-card px-4 py-3 text-lg font-semibold", banner === "answered" ? "bg-chip-high-bg text-chip-high-fg" : "bg-success-bg text-success")}>
            {banner === "answered" ? (
              <>
                <p>Konfirmasi ini sudah dijawab.</p>
                <p className="mt-1 text-base font-normal">Status saat ini: {statusLabel(status.status_category)}</p>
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
  const sorted = [...entries].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  return (
    <section aria-labelledby="thread-h" className="flex flex-col gap-3">
      <h2 id="thread-h" className="text-xl font-bold">
        Percakapan
      </h2>
      <ol className="flex flex-col gap-3">
        {sorted.map((e, i) => {
          const team = e.kind === "member";
          return (
            <li key={`${e.created_at}-${i}`} className={cn("rounded-card border bg-surface px-4 py-3", team ? "border-border" : "border-l-4 border-accent")}>
              <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-base">
                <span className="font-semibold">
                  {team ? "Tim developer" : e.author_name}
                  {!team && e.mine && <span className="font-normal text-muted"> (Anda)</span>}
                </span>
                <time dateTime={e.created_at} className="text-muted">
                  {fmt(e.created_at)}
                </time>
              </p>
              <p className="mt-1 whitespace-pre-wrap break-words text-lg">{e.body_text}</p>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Next-step copy for a request that is closed to the requester. */
export function ClosedNote({ category }: { category: string }) {
  return (
    <p className="rounded-card border border-border bg-surface px-4 py-3 text-lg">
      {category === "cancelled" ? "Permintaan ini dibatalkan." : "Permintaan ini sudah selesai. Tidak ada yang perlu Anda lakukan."}
    </p>
  );
}
