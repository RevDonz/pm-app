"use client";

import { Check, Pencil, RefreshCw, X } from "lucide-react";
import { Fragment, useId, useState } from "react";
import { formatJakarta, relativeTime } from "@/lib/activity";
import { showSnackbar } from "@/lib/snackbar";
import {
  adviceText,
  BURST_FOR_MS,
  clockWIB,
  deliveryEventText,
  deliveryOk,
  deliveryStatusText,
  eventTypesText,
  hostOf,
  MAX_DELIVERIES,
  patchWebhook,
  pingWebhook,
  queueText,
  useDeliveries,
  type Delivery,
  type WebhookDTO,
} from "@/lib/webhooks";
import { formatDayMonth, todayWIB } from "@/lib/wib";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow } from "@/lib/useNow";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { SnackbarHost } from "@/components/ui/Snackbar";
import { cn } from "@/components/ui/cn";
import { useWebhookAction } from "./useWebhookAction";
import { WebhookBanners, WebhookChip, WebhookNote, type WebhookAct } from "./WebhookStatus";

/** Detail webhook (spec §5.9.8): a 480 px side sheet, full screen on phones. State, deliveries, then its buttons. */
export function WebhookDetail({ webhook: w, act, onClose, onCloseAutoFocus }: { webhook: WebhookDTO; act: WebhookAct; onClose: () => void; onCloseAutoFocus: (event: Event) => void }) {
  const now = useNow();
  const pingHelp = useId();
  const { busy, error, run } = useWebhookAction(w.project_id);
  const [burstUntil, setBurstUntil] = useState(0);
  const log = useDeliveries(w.id, burstUntil);
  const queue = queueText(w);

  const ping = () =>
    run(
      "ping",
      () => pingWebhook(w.id),
      () => {
        showSnackbar({ text: "Ping dikirim. Hasilnya muncul di Pengiriman terakhir." });
        setBurstUntil(Date.now() + BURST_FOR_MS);
        void log.refetch();
      },
    );
  const pause = () => run("pause", () => patchWebhook(w.id, { state: "paused" }), () => showSnackbar({ text: "Webhook dijeda." }));

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      onCloseAutoFocus={onCloseAutoFocus}
      title={`Webhook ke ${hostOf(w.url)}`}
      variant="sheet"
      // wrap-anywhere only on free text: inherited by the delivery table it would break words mid-letter.
      className="pt-5 max-md:pb-[var(--sysbar-h,0px)] md:w-[480px]! md:min-w-0! *:[h2]:px-4 *:[h2]:pr-14 *:[h2]:wrap-anywhere"
    >
      {/* Above the footer below, not over its buttons. */}
      <SnackbarHost place="bottom-[calc(10rem+var(--sysbar-h,0px))] w-full md:bottom-36 md:w-[480px]" />
      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain border-t border-border px-4 py-4">
        <section aria-label="Keadaan" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <WebhookChip webhook={w} />
            {queue && <span className="text-sm text-muted">{queue}</span>}
          </div>
          <WebhookNote webhook={w} />
          <WebhookBanners webhook={w} act={act} />
        </section>
        <section aria-label="Pengaturan webhook" className="flex items-start gap-3">
          <dl className="grid min-w-0 flex-1 grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">URL</dt>
            <dd className="break-all">{w.url}</dd>
            {w.description && (
              <>
                <dt className="text-muted">Keterangan</dt>
                <dd className="wrap-anywhere">{w.description}</dd>
              </>
            )}
            <dt className="text-muted">Event</dt>
            <dd>{eventTypesText(w.event_types)}</dd>
            <dt className="text-muted">Pemilik</dt>
            <dd className="wrap-anywhere">{w.owner.name}</dd>
          </dl>
          <Button variant="secondary" onClick={(e) => act("edit", w, e.currentTarget)}>
            <Pencil aria-hidden className="size-4" />
            Ubah
          </Button>
        </section>
        <section aria-labelledby={`${pingHelp}-log`} className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h3 id={`${pingHelp}-log`} data-sheet-heading="" tabIndex={-1} className="font-semibold">
              Pengiriman terakhir
            </h3>
            <Button variant="ghost" aria-label="Muat ulang pengiriman terakhir" onClick={() => void log.refetch()} className="px-3">
              <RefreshCw aria-hidden className={cn("size-4", log.isFetching && "animate-spin motion-reduce:animate-none")} />
              Muat ulang
            </Button>
          </div>
          {log.isPending && <DeliveriesSkeleton />}
          {log.isError && !log.data && <LoadFailed title="Riwayat pengiriman tidak bisa dimuat." onRetry={() => void log.refetch()} busy={log.isFetching} level={4} />}
          {log.isError && log.data && (
            <p role="alert" className="text-sm font-semibold text-danger">
              Riwayat belum diperbarui. Tekan Muat ulang untuk mencoba lagi.
            </p>
          )}
          {log.data?.length === 0 && (
            <p className="rounded-card border border-dashed border-border-strong px-4 py-6 text-center text-muted">
              Belum ada pengiriman. Tekan <strong className="font-semibold text-text">Kirim ping</strong> untuk mencoba.
            </p>
          )}
          {log.data && log.data.length > 0 && (
            <>
              <Advice newest={log.data[0]} />
              <Deliveries rows={log.data} now={now} />
              {log.data.length >= MAX_DELIVERIES && <p className="text-sm text-muted">Hanya {MAX_DELIVERIES} pengiriman terakhir yang disimpan.</p>}
            </>
          )}
        </section>
      </div>
      <div className="flex flex-col gap-2 border-t border-border bg-surface px-4 py-3">
        <FormError message={error} />
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={() => void ping()} loading={busy === "ping"} aria-describedby={w.state === "active" ? undefined : pingHelp}>
            Kirim ping
          </Button>
          {w.state === "active" ? (
            <Button variant="secondary" onClick={() => void pause()} loading={busy === "pause"}>
              Jeda
            </Button>
          ) : (
            <Button variant="secondary" onClick={(e) => act("resume", w, e.currentTarget)}>
              Lanjutkan
            </Button>
          )}
          <Button variant="secondary" onClick={(e) => act("rotate", w, e.currentTarget)} className="max-md:px-2">
            Putar ulang rahasia
          </Button>
          {/* "!": the variant's own text colour comes later in the stylesheet. */}
          <Button variant="secondary" onClick={(e) => act("delete", w, e.currentTarget)} className="text-danger!">
            Hapus
          </Button>
        </div>
        {w.state !== "active" && (
          <p id={pingHelp} className="text-sm text-muted">
            Ping tidak memajukan antrean.
          </p>
        )}
      </div>
    </Dialog>
  );
}

function Advice({ newest }: { newest: Delivery }) {
  const text = adviceText(newest);
  return text && <p className="rounded-control bg-bg px-3 py-2 text-sm">{text}</p>;
}

/** A long type ("attachment.created") may break after its dot, nowhere else. */
function EventName({ d }: { d: Delivery }) {
  const [head, ...rest] = deliveryEventText(d).split(".");
  return (
    <>
      {head}
      {rest.map((part, i) => (
        <Fragment key={i}>
          .<wbr />
          {part}
        </Fragment>
      ))}
    </>
  );
}

/** Relative, with the WIB time under it. */
function When({ at, now }: { at: string; now: number }) {
  return (
    <time dateTime={at} title={formatJakarta(at)} className="whitespace-nowrap">
      {relativeTime(at, now)}
      <span className="block text-xs text-muted tabular-nums">
        {formatDayMonth(todayWIB(Date.parse(at)))} {clockWIB(at)}
      </span>
    </time>
  );
}

/** The result in words and a mark, never by colour alone. */
function Result({ d }: { d: Delivery }) {
  const ok = deliveryOk(d);
  const Icon = ok ? Check : X;
  return (
    <span className={cn("inline-flex items-start gap-1 font-semibold", ok ? "text-success" : "text-danger")}>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span>
        <span className="sr-only">{ok ? "Berhasil: " : "Gagal: "}</span>
        {deliveryStatusText(d)}
      </span>
    </span>
  );
}

const TH = "px-2 py-2 text-left text-sm font-semibold text-muted first:pl-3 last:pr-3";
const TD = "px-2 py-2 align-top text-sm first:pl-3 last:pr-3";

function Deliveries({ rows, now }: { rows: Delivery[]; now: number }) {
  const phone = useMediaQuery("(max-width: 767px)");
  if (phone) {
    return (
      <ul aria-label="Pengiriman terakhir" className="divide-y divide-border rounded-card border border-border">
        {rows.map((d) => (
          <li key={d.id} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
            <div className="min-w-0">
              <p className="font-semibold">
                <EventName d={d} />
              </p>
              <When at={d.at} now={now} />
            </div>
            <div className="max-w-[50%] text-right">
              <Result d={d} />
            </div>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="rounded-card border border-border">
      <table aria-label="Pengiriman terakhir" className="w-full">
        <thead className="border-b border-border">
          <tr>
            <th scope="col" className={TH}>Waktu</th>
            <th scope="col" className={TH}>Event</th>
            <th scope="col" className={TH}>Status</th>
            <th scope="col" className={TH}>Durasi</th>
            <th scope="col" className={`${TH} text-right`}>Percobaan</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((d) => (
            <tr key={d.id}>
              <td className={TD}>
                <When at={d.at} now={now} />
              </td>
              <td className={TD}>
                <EventName d={d} />
              </td>
              <td className={TD}>
                <Result d={d} />
              </td>
              <td className={`${TD} whitespace-nowrap tabular-nums`}>{d.attempt === 0 ? "–" : `${d.duration_ms} ms`}</td>
              <td className={`${TD} text-right tabular-nums`}>{d.attempt === 0 ? "–" : d.attempt}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DeliveriesSkeleton() {
  return (
    <div role="status" aria-label="Memuat riwayat pengiriman" className="divide-y divide-border rounded-card border border-border">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex items-center justify-between gap-4 px-3 py-3">
          <Skeleton className="h-4 w-20 rounded-control" />
          <Skeleton className="h-4 w-24 rounded-control" />
          <Skeleton className="h-4 w-12 rounded-control" />
        </div>
      ))}
    </div>
  );
}
