"use client";

import { BarChart3, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { clockText, updatedText, type AnalyticsQuery } from "@/lib/analytics";
import { ApiError, apiErrorText } from "@/lib/api";

const isApi = (err: unknown, ...statuses: number[]) => err instanceof ApiError && statuses.includes(err.status);

/**
 * What an Analitik page shows around its numbers (spec §5.5): skeleton, failure, "not on this server" (an api
 * from before Fase 3), and over older numbers the ribbon that says how old they are. A filter or range the api
 * refuses (422), too many requests (429) and "took too long" (503) speak with the api's own words.
 */
export function ReportFrame<T extends { generated_at: string }>({ query, skeleton, children }: { query: AnalyticsQuery<T>; skeleton: ReactNode; children: (data: NonNullable<AnalyticsQuery<T>["data"]>) => ReactNode }) {
  const { data, error, updating, fetching, reload } = query;
  if (error instanceof ApiError && error.status === 404 && error.code === "not_found") return <EmptyState role="status" icon={BarChart3} text="Analitik belum tersedia di server ini." />;
  if (!data) {
    if (!error) return skeleton;
    return <LoadFailed title="Analitik tidak bisa dimuat." hint={apiErrorText(error, "Periksa koneksi Anda, lalu coba lagi.")} onRetry={reload} busy={fetching} />;
  }
  return (
    <>
      {!!error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
          <p>
            {isApi(error, 422, 429, 503) ? (error as ApiError).message : "Gagal memperbarui."} Data dari {clockText(data.report.generated_at)}.
          </p>
          <Button variant="secondary" onClick={reload} loading={fetching}>
            Coba lagi
          </Button>
        </div>
      )}
      <div aria-busy={updating || undefined} className={cn("flex flex-col gap-4 transition-opacity duration-150 ease-out", updating && "opacity-60")}>
        {children(data)}
      </div>
    </>
  );
}

/** "Diperbarui 10.42 · Muat ulang": the numbers do not follow changes by themselves (G13). */
export function Updated<T extends { generated_at: string }>({ query }: { query: AnalyticsQuery<T> }) {
  if (!query.data) return null;
  return (
    <p className="flex items-center gap-1 text-sm text-muted">
      <span role="status" className="tabular-nums">
        {updatedText(query.data.report.generated_at)}
      </span>
      <span aria-hidden>·</span>
      <button
        type="button"
        onClick={() => !query.fetching && query.reload()}
        aria-disabled={query.fetching || undefined}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-control px-1.5 font-semibold text-accent-text hover:underline aria-disabled:opacity-60 md:min-h-8"
      >
        <RotateCw aria-hidden className={cn("size-3.5", query.fetching && "animate-spin motion-reduce:animate-none")} />
        Muat ulang
      </button>
    </p>
  );
}

/** Title, subtitle and, at the right, how fresh the numbers are. `level` 1 on a page without a project header. */
export function AnalyticsHeading({ level, title, subtitle, children }: { level: 1 | 2; title: string; subtitle: string; children: ReactNode }) {
  const Title = `h${level}` as const;
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
      <div className="min-w-0 max-w-2xl flex-1 basis-72">
        <Title className={cn("flex items-center gap-2 font-bold", level === 1 ? "text-xl md:text-2xl" : "text-lg")}>
          <BarChart3 aria-hidden className={cn("shrink-0 text-muted", level === 1 ? "size-6" : "size-5")} />
          {title}
        </Title>
        <p className="text-sm text-muted">{subtitle}</p>
      </div>
      {children}
    </div>
  );
}
