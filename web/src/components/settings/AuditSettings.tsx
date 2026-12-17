"use client";

import { Download, ScrollText } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { formatJakarta } from "@/lib/activity";
import {
  AUDIT_GROUPS,
  emailKindText,
  emailStatusText,
  emailTaskHref,
  exportUrl,
  NO_EMAIL_FILTER,
  NO_EVENT_FILTER,
  targetHref,
  targetText,
  useAuditEmails,
  useAuditEvents,
  type AuditEmail,
  type AuditEvent,
  type AuditTab,
  type EmailFilter,
  type EventFilter,
} from "@/lib/audit";
import { useUsers } from "@/lib/queries";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { EmptyState } from "@/components/ui/EmptyState";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";

const TH = "px-3 py-2 text-left text-sm font-semibold text-muted";
const TD = "px-3 py-2 align-top";
const SELECT = "min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10";

const SUBTABS: { id: AuditTab; label: string }[] = [
  { id: "aktivitas", label: "Aktivitas" },
  { id: "email", label: "Email keluar" },
];

/**
 * Tab "Audit" (admins only; the caller checks): who did what (the audit log and the task histories) and which
 * emails went out. The sub-tab is in the URL (?view=email). Nothing here shows an email body or a link token: the
 * api never sends them.
 */
export function AuditSettings() {
  const view: AuditTab = useSearchParams().get("view") === "email" ? "email" : "aktivitas";
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">Audit</h2>
        <p className="text-sm text-muted">Catatan siapa melakukan apa, disimpan 12 bulan. Hanya admin yang bisa melihatnya.</p>
      </div>
      <nav aria-label="Bagian audit">
        <ul className="flex gap-2">
          {SUBTABS.map((t) => (
            <li key={t.id}>
              <Link
                href={t.id === "aktivitas" ? "/settings?tab=audit" : `/settings?tab=audit&view=${t.id}`}
                aria-current={view === t.id ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-11 items-center rounded-chip border px-4 text-base font-semibold md:min-h-9",
                  view === t.id ? "border-accent bg-accent/10 text-accent-text" : "border-border bg-surface text-muted hover:text-text",
                )}
              >
                {t.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {view === "aktivitas" ? <Events /> : <Emails />}
    </div>
  );
}

function Filters({ onApply, onReset, children, draft }: { onApply: () => void; onReset: () => void; children: ReactNode; draft: boolean }) {
  return (
    <form
      aria-label="Saring"
      onSubmit={(e) => {
        e.preventDefault();
        onApply();
      }}
      className="grid grid-cols-1 gap-3 rounded-card border border-border bg-surface p-4 sm:grid-cols-2 lg:grid-cols-3"
    >
      {children}
      <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-3">
        <Button type="submit">Terapkan</Button>
        <Button variant="secondary" onClick={onReset} disabled={!draft}>
          Atur ulang
        </Button>
      </div>
    </form>
  );
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = `audit-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold text-text">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

function Toolbar({ tab, filter, shown }: { tab: AuditTab; filter: Record<string, string>; shown: number | null }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p role="status" className="text-sm text-muted">
        {shown === null ? "Memuat…" : `${shown} baris dimuat`}
      </p>
      <a
        href={exportUrl(tab, filter)}
        download
        className="inline-flex min-h-11 items-center justify-center gap-2 rounded-control border border-border bg-surface px-4 text-base font-semibold hover:bg-bg md:min-h-9"
      >
        <Download aria-hidden className="size-4" />
        Unduh CSV
      </a>
    </div>
  );
}

function More({ show, busy, onClick }: { show: boolean; busy: boolean; onClick: () => void }) {
  if (!show) return null;
  return (
    <Button variant="secondary" loading={busy} onClick={onClick} className="self-center">
      Muat lagi
    </Button>
  );
}

function Loading() {
  return (
    <div role="status" aria-label="Memuat" className="flex flex-col gap-2">
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-12 w-full rounded-card" />
      ))}
    </div>
  );
}

// ---- Aktivitas ----

function Events() {
  const users = useUsers();
  const [draft, setDraft] = useState<EventFilter>(NO_EVENT_FILTER);
  const [filter, setFilter] = useState<EventFilter>(NO_EVENT_FILTER);
  const query = useAuditEvents(filter);
  const rows = query.data?.pages.flatMap((p) => p.rows) ?? null;
  const set = (k: keyof EventFilter) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  return (
    <>
      <Filters
        draft={JSON.stringify(draft) !== JSON.stringify(NO_EVENT_FILTER) || JSON.stringify(filter) !== JSON.stringify(NO_EVENT_FILTER)}
        onApply={() => setFilter(draft)}
        onReset={() => {
          setDraft(NO_EVENT_FILTER);
          setFilter(NO_EVENT_FILTER);
        }}
      >
        <Field label="Orang">
          {(id) => (
            <select id={id} value={draft.user} onChange={set("user")} className={SELECT}>
              <option value="">Semua orang</option>
              {(users.data ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Jenis aksi">
          {(id) => (
            <select id={id} value={draft.group} onChange={set("group")} className={SELECT}>
              <option value="">Semua aksi</option>
              {AUDIT_GROUPS.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Input label="Cari" type="search" value={draft.q} onChange={set("q")} maxLength={100} placeholder="Nama, aksi, email" />
        <Input label="Dari tanggal" type="date" value={draft.from} onChange={set("from")} />
        <Input label="Sampai tanggal" type="date" value={draft.to} onChange={set("to")} />
      </Filters>
      <Toolbar tab="aktivitas" filter={{ ...filter }} shown={rows ? rows.length : null} />
      {query.isPending && <Loading />}
      {query.isError && !rows && <LoadFailed title="Log audit tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} level={3} />}
      {rows?.length === 0 && <EmptyState icon={ScrollText} text="Tidak ada aktivitas yang cocok." role="status" />}
      {rows && rows.length > 0 && <EventList rows={rows} />}
      <More show={!!query.hasNextPage} busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />
      {query.isError && rows && <p role="alert" className="text-sm font-semibold text-danger">Halaman berikutnya tidak bisa dimuat. Coba lagi.</p>}
    </>
  );
}

function TargetCell({ e }: { e: AuditEvent }) {
  const href = targetHref(e.target);
  const text = targetText(e.target);
  return href ? (
    <Link href={href} className="inline-flex min-h-11 items-center font-semibold text-accent-text underline wrap-anywhere md:min-h-0">
      {text}
    </Link>
  ) : (
    <span className="wrap-anywhere">{text}</span>
  );
}

function EventList({ rows }: { rows: AuditEvent[] }) {
  const phone = useMediaQuery("(max-width: 767px)");
  if (phone) {
    return (
      <ul aria-label="Aktivitas" className="flex flex-col gap-3">
        {rows.map((e) => (
          <li key={e.id} className="flex flex-col gap-1 rounded-card border border-border bg-surface p-4">
            <span className="font-semibold">{e.label}</span>
            {e.detail && <span className="text-sm text-muted wrap-anywhere">{e.detail}</span>}
            <dl className="mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">Waktu</dt>
              <dd>{formatJakarta(e.at)}</dd>
              <dt className="text-muted">Siapa</dt>
              <dd className="wrap-anywhere">{e.actor}</dd>
              <dt className="text-muted">Target</dt>
              <dd>
                <TargetCell e={e} />
              </dd>
            </dl>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div tabIndex={0} role="region" aria-label="Tabel aktivitas" className="overflow-x-auto rounded-card border border-border bg-surface">
      <table aria-label="Aktivitas" className="w-full">
        <thead className="border-b border-border">
          <tr>
            <th scope="col" className={TH}>Waktu</th>
            <th scope="col" className={TH}>Siapa</th>
            <th scope="col" className={TH}>Aksi</th>
            <th scope="col" className={TH}>Target</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((e) => (
            <tr key={e.id}>
              <td className={cn(TD, "whitespace-nowrap text-sm")}>{formatJakarta(e.at)}</td>
              <td className={cn(TD, "wrap-anywhere")}>{e.actor}</td>
              <td className={TD}>
                <span className="font-semibold">{e.label}</span>
                {e.detail && <p className="text-sm text-muted wrap-anywhere">{e.detail}</p>}
              </td>
              <td className={TD}>
                <TargetCell e={e} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---- Email keluar ----

const STATUS_STYLE: Record<AuditEmail["status"], string> = {
  sent: "text-success",
  queued: "text-muted",
  failed: "text-danger",
};

function Emails() {
  const [draft, setDraft] = useState<EmailFilter>(NO_EMAIL_FILTER);
  const [filter, setFilter] = useState<EmailFilter>(NO_EMAIL_FILTER);
  const query = useAuditEmails(filter);
  const rows = query.data?.pages.flatMap((p) => p.rows) ?? null;
  const set = (k: keyof EmailFilter) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  return (
    <>
      <Filters
        draft={JSON.stringify(draft) !== JSON.stringify(NO_EMAIL_FILTER) || JSON.stringify(filter) !== JSON.stringify(NO_EMAIL_FILTER)}
        onApply={() => setFilter(draft)}
        onReset={() => {
          setDraft(NO_EMAIL_FILTER);
          setFilter(NO_EMAIL_FILTER);
        }}
      >
        <Field label="Status">
          {(id) => (
            <select id={id} value={draft.status} onChange={set("status")} className={SELECT}>
              <option value="">Semua status</option>
              <option value="sent">Terkirim</option>
              <option value="queued">Antre</option>
              <option value="failed">Gagal</option>
            </select>
          )}
        </Field>
        <Input label="Cari" type="search" value={draft.q} onChange={set("q")} maxLength={100} placeholder="Penerima, subjek" />
        <div className="hidden lg:block" />
        <Input label="Dari tanggal" type="date" value={draft.from} onChange={set("from")} />
        <Input label="Sampai tanggal" type="date" value={draft.to} onChange={set("to")} />
      </Filters>
      <Toolbar tab="email" filter={{ ...filter }} shown={rows ? rows.length : null} />
      {query.isPending && <Loading />}
      {query.isError && !rows && <LoadFailed title="Email keluar tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} level={3} />}
      {rows?.length === 0 && <EmptyState icon={ScrollText} text="Tidak ada email yang cocok." role="status" />}
      {rows && rows.length > 0 && <EmailList rows={rows} />}
      <More show={!!query.hasNextPage} busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} />
      {query.isError && rows && <p role="alert" className="text-sm font-semibold text-danger">Halaman berikutnya tidak bisa dimuat. Coba lagi.</p>}
    </>
  );
}

function StatusCell({ e }: { e: AuditEmail }) {
  return (
    <>
      <span className={cn("font-semibold", STATUS_STYLE[e.status])}>{emailStatusText(e.status)}</span>
      {e.last_error && <p className="text-sm text-muted wrap-anywhere">{e.last_error}</p>}
    </>
  );
}

function TaskCell({ e }: { e: AuditEmail }) {
  const href = emailTaskHref(e);
  if (!href) return <span className="text-muted">–</span>;
  return (
    <Link href={href} className="inline-flex min-h-11 items-center font-semibold text-accent-text underline wrap-anywhere md:min-h-0">
      {e.task_key}
    </Link>
  );
}

function EmailList({ rows }: { rows: AuditEmail[] }) {
  const phone = useMediaQuery("(max-width: 767px)");
  if (phone) {
    return (
      <ul aria-label="Email keluar" className="flex flex-col gap-3">
        {rows.map((e) => (
          <li key={e.id} className="flex flex-col gap-1 rounded-card border border-border bg-surface p-4">
            <span className="font-semibold wrap-anywhere">{e.subject}</span>
            <dl className="mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">Waktu</dt>
              <dd>{formatJakarta(e.at)}</dd>
              <dt className="text-muted">Jenis</dt>
              <dd>{emailKindText(e.kind)}</dd>
              <dt className="text-muted">Penerima</dt>
              <dd className="wrap-anywhere">{e.to}</dd>
              <dt className="text-muted">Status</dt>
              <dd>
                <StatusCell e={e} />
              </dd>
              <dt className="text-muted">Task</dt>
              <dd>
                <TaskCell e={e} />
              </dd>
            </dl>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div tabIndex={0} role="region" aria-label="Tabel email keluar" className="overflow-x-auto rounded-card border border-border bg-surface">
      <table aria-label="Email keluar" className="w-full">
        <thead className="border-b border-border">
          <tr>
            <th scope="col" className={TH}>Waktu</th>
            <th scope="col" className={TH}>Jenis</th>
            <th scope="col" className={TH}>Penerima</th>
            <th scope="col" className={TH}>Subjek</th>
            <th scope="col" className={TH}>Status</th>
            <th scope="col" className={TH}>Task</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((e) => (
            <tr key={e.id}>
              <td className={cn(TD, "whitespace-nowrap text-sm")}>{formatJakarta(e.at)}</td>
              <td className={TD}>{emailKindText(e.kind)}</td>
              <td className={cn(TD, "wrap-anywhere")}>{e.to}</td>
              <td className={cn(TD, "wrap-anywhere")}>{e.subject}</td>
              <td className={TD}>
                <StatusCell e={e} />
              </td>
              <td className={TD}>
                <TaskCell e={e} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
