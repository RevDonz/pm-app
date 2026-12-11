"use client";

import { AlertTriangle } from "lucide-react";
import { useId, useState } from "react";
import type { Item } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";

/** The api's limit for a decline reason (invalid_reason). */
export const MAX_REASON = 1000;

export const NOTIFY_LABEL = "Beri tahu pemohon lewat email bahwa permintaannya dibatalkan.";
export const SECOND_EMAIL_WARNING =
  "Permintaan ini pernah ditolak sebelumnya, jadi pemohon mungkin sudah menerima email pembatalan. Bila tetap dicentang, pemohon akan menerima email lagi.";

/**
 * Whether the request was declined before: true / false once known; null
 * while its activity loads or when it could not be read ("unknown": the
 * warning shows, to be safe).
 */
export type DeclinedBefore = boolean | null;

/**
 * The cancel email choice of a decline (and of Tandai duplikat, which
 * declines too): only when the request has a requester email, on by default
 * (the api's default too). A request that was declined before and reopened
 * has already cost the requester one email: say so while a second would go out
 * (also while that is unknown, `declinedBefore` null).
 */
export function NotifyRequester({
  item,
  checked,
  onChange,
  declinedBefore,
}: {
  item: Item;
  checked: boolean;
  onChange: (on: boolean) => void;
  declinedBefore: DeclinedBefore;
}) {
  const id = useId();
  const email = item.requester?.email;
  if (!email) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-3">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby={`${id}-to`}
          className="mt-0.5 size-5 shrink-0 accent-[var(--accent)]"
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <label htmlFor={id} className="text-sm font-semibold text-text">
            {NOTIFY_LABEL}
          </label>
          <span id={`${id}-to`} className="break-all text-sm text-muted">
            Ke {email}
          </span>
        </div>
      </div>
      {declinedBefore !== false && checked && (
        <p data-second-email className="flex items-start gap-2 rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span>{SECOND_EMAIL_WARNING}</span>
        </p>
      )}
    </div>
  );
}

export interface DeclineInput {
  reason: string;
  notify_requester?: boolean;
}

/**
 * "Tolak permintaan?" (spec §5.5): an optional reason (an internal comment,
 * never sent to the requester) and, with a requester email, the cancel email
 * choice. `onDecline` resolves to an error message (shown here) or null (the
 * caller closes the dialog).
 */
export function DeclineDialog({
  item,
  declinedBefore,
  checking = false,
  onDecline,
  onClose,
}: {
  item: Item;
  declinedBefore: DeclinedBefore;
  /** The check is still running: Tolak waits (a second email must not go out unwarned). */
  checking?: boolean;
  onDecline: (input: DeclineInput) => Promise<string | null>;
  onClose: () => void;
}) {
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasEmail = !!item.requester?.email;

  const submit = async () => {
    if (busy || (checking && hasEmail && notify)) return;
    setBusy(true);
    setError(null);
    const err = await onDecline(hasEmail ? { reason: reason.trim(), notify_requester: notify } : { reason: reason.trim() });
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()} title="Tolak permintaan?" description={`${item.key} · ${item.title}`}>
      <form
        className="mt-4 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor={reasonId} className="text-sm font-semibold text-text">
            Alasan (opsional, dicatat sebagai komentar internal)
          </label>
          <textarea
            id={reasonId}
            value={reason}
            maxLength={MAX_REASON}
            rows={3}
            onChange={(e) => setReason(e.target.value)}
            className="min-h-20 w-full rounded-control border border-border-strong bg-surface px-3 py-2 text-base text-text placeholder:text-muted hover:border-muted md:text-sm"
          />
        </div>
        <NotifyRequester item={item} checked={notify} onChange={setNotify} declinedBefore={declinedBefore} />
        <FormError message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Batal
          </Button>
          <Button type="submit" variant="danger" loading={busy} disabled={checking && hasEmail && notify}>
            Tolak
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
