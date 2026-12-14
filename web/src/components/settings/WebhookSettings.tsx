"use client";

import { ChevronRight, Plus, Webhook } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState } from "react";
import { formatJakarta, relativeTime } from "@/lib/activity";
import { MAX_WEBHOOKS, queueText, useWebhooks, type WebhookDTO } from "@/lib/webhooks";
import { useNow } from "@/lib/useNow";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { DeleteWebhookDialog } from "./DeleteWebhookDialog";
import { ResumeWebhookDialog } from "./ResumeWebhookDialog";
import { RotateSecretDialog } from "./RotateSecretDialog";
import { useReturnFocus } from "./useReturnFocus";
import { WebhookDetail } from "./WebhookDetail";
import { WebhookDialog } from "./WebhookDialog";
import { WebhookBanners, WebhookChip, WebhookNote, type WebhookAct } from "./WebhookStatus";

type Open =
  | { kind: "create" }
  // `webhook`: as it was when the dialog opened, for when it disappears from the list meanwhile.
  | { kind: "edit" | "resume" | "delete"; webhook: WebhookDTO }
  | { kind: "rotate"; webhook: WebhookDTO; urlChanged: boolean };

/** Pengaturan proyek › Webhook (spec §5.9.8), admins only. At most one detail sheet and one dialog over it. */
export function WebhookSettings({ projectId }: { projectId: string }) {
  const query = useWebhooks(projectId);
  const [detail, setDetail] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const limitId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const detailFocus = useReturnFocus(heading);
  const dialogFocus = useReturnFocus(heading);
  // One dialog gives way to the next (Ubah → Putar ulang rahasia): the focus goes there, not back.
  const replaced = useRef(false);
  // Opened by a banner's button: it goes once the webhook is resumed, though it is still there as the dialog closes.
  const fromBanner = useRef(false);

  const list = query.data;
  const find = (id: string) => list?.find((w) => w.id === id);
  const shown = detail === null ? undefined : find(detail);
  const full = !!list && list.length >= MAX_WEBHOOKS;

  const act: WebhookAct = (kind, webhook, from) => {
    if (kind === "detail") {
      detailFocus.openedBy(from);
      setDetail(webhook.id);
      return;
    }
    dialogFocus.openedBy(from);
    fromBanner.current = from.closest("[data-webhook-banner]") !== null;
    setOpen(kind === "rotate" ? { kind, webhook, urlChanged: false } : { kind, webhook });
  };
  const closeDialog = () => setOpen(null);
  function focusAfterDialog(e: Event) {
    if (replaced.current) {
      replaced.current = false;
      e.preventDefault();
      return;
    }
    dialogFocus.onCloseAutoFocus(e);
  }

  const add = (
    <Button
      onClick={(e) => {
        dialogFocus.openedBy(e.currentTarget);
        setOpen({ kind: "create" });
      }}
      disabled={full}
      aria-describedby={full ? limitId : undefined}
    >
      <Plus aria-hidden className="size-4" />
      Tambah webhook
    </Button>
  );

  return (
    <section aria-labelledby="webhook" className="flex flex-col gap-3">
      <h3 ref={heading} tabIndex={-1} id="webhook" className="self-start scroll-mt-6 text-lg font-semibold">
        Webhook
      </h3>
      <p className="text-sm text-muted">
        Kirim event proyek ini ke layanan lain, misalnya bot chat tim, setiap ada perubahan. Payload tidak pernah memuat email atau percakapan dengan pemohon.{" "}
        <Link href="/docs/api#webhook" className="font-semibold text-accent-text underline underline-offset-2">
          Format payload
        </Link>
      </p>

      {query.isPending && <ListSkeleton />}
      {query.isError && !list && <LoadFailed title="Webhook tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} level={4} />}
      {list?.length === 0 && <EmptyState icon={Webhook} text="Belum ada webhook." action={add} />}
      {list && list.length > 0 && (
        <>
          <ul aria-label="Daftar webhook" className="flex flex-col gap-3">
            {list.map((w) => (
              <WebhookCard key={w.id} webhook={w} act={act} />
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            {add}
            {full && (
              <p id={limitId} className="text-sm text-muted">
                Maksimal {MAX_WEBHOOKS} webhook per proyek. Hapus yang tidak dipakai untuk menambah yang baru.
              </p>
            )}
          </div>
        </>
      )}

      {shown && <WebhookDetail webhook={shown} act={act} onClose={() => setDetail(null)} onCloseAutoFocus={detailFocus.onCloseAutoFocus} />}
      {(open?.kind === "create" || open?.kind === "edit") && (
        <WebhookDialog
          projectId={projectId}
          webhook={open.kind === "edit" ? (find(open.webhook.id) ?? null) : undefined}
          onClose={(result, urlChanged) => {
            if (result === "created") dialogFocus.toHeading();
            // The receiver at the old address still holds the secret: offer a new one right away.
            if (open.kind === "edit" && urlChanged) {
              replaced.current = true;
              setOpen({ kind: "rotate", webhook: find(open.webhook.id) ?? open.webhook, urlChanged: true });
            } else closeDialog();
          }}
          onCloseAutoFocus={focusAfterDialog}
        />
      )}
      {open?.kind === "resume" && (
        <ResumeWebhookDialog
          webhook={find(open.webhook.id) ?? open.webhook}
          onClose={(resumed) => {
            if (resumed && fromBanner.current) dialogFocus.toHeading();
            closeDialog();
          }}
          onCloseAutoFocus={focusAfterDialog}
        />
      )}
      {open?.kind === "rotate" && (
        <RotateSecretDialog webhook={find(open.webhook.id) ?? open.webhook} urlChanged={open.urlChanged} onClose={closeDialog} onCloseAutoFocus={focusAfterDialog} />
      )}
      {open?.kind === "delete" && (
        <DeleteWebhookDialog
          webhook={find(open.webhook.id) ?? open.webhook}
          onClose={(deleted) => {
            if (deleted) {
              dialogFocus.toHeading();
              detailFocus.toHeading();
              setDetail(null);
            }
            closeDialog();
          }}
          onCloseAutoFocus={focusAfterDialog}
        />
      )}
    </section>
  );
}

function WebhookCard({ webhook: w, act }: { webhook: WebhookDTO; act: WebhookAct }) {
  const now = useNow();
  const queue = queueText(w);
  return (
    <li className="relative flex flex-col gap-2 rounded-card border border-border bg-surface p-4 hover:border-border-strong">
      <div className="flex items-center gap-3 max-md:flex-wrap">
        <button
          type="button"
          data-webhook-home=""
          onClick={(e) => act("detail", w, e.currentTarget)}
          // The whole card opens the detail; the banners' own buttons sit above it.
          className="min-w-0 flex-1 truncate rounded-control text-left font-semibold after:absolute after:inset-0 after:rounded-card max-md:basis-full"
        >
          <span className="sr-only">Detail webhook </span>
          {w.url}
        </button>
        <WebhookChip webhook={w} />
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted max-md:ml-auto" />
      </div>
      {w.description && <p className="text-sm wrap-anywhere">{w.description}</p>}
      <p className="text-sm text-muted">
        {w.last_delivered_at ? (
          <span title={formatJakarta(w.last_delivered_at)}>Terakhir terkirim {relativeTime(w.last_delivered_at, now)}</span>
        ) : (
          "Belum pernah terkirim"
        )}
        {queue && ` · ${queue}`}
      </p>
      <WebhookNote webhook={w} />
      <WebhookBanners webhook={w} act={act} />
    </li>
  );
}

function ListSkeleton() {
  return (
    <div role="status" aria-label="Memuat webhook" className="flex flex-col gap-3">
      {[0, 1].map((i) => (
        <div key={i} className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
          <div className="flex items-center justify-between gap-4">
            <Skeleton className="h-4 w-64 max-w-[60%] rounded-control" />
            <Skeleton className="h-5 w-16 rounded-chip" />
          </div>
          <Skeleton className="h-3 w-40 rounded-control" />
        </div>
      ))}
    </div>
  );
}
