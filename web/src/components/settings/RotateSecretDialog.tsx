"use client";

import { useRef, useState } from "react";
import { formatJakarta } from "@/lib/activity";
import { rotateSecret, type WebhookDTO } from "@/lib/webhooks";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { useWebhookAction } from "./useWebhookAction";
import { WebhookSecret } from "./WebhookSecret";

// The new secret may exist without anyone having seen it. Rotating again gives one that is, and ends the old one.
const LOST =
  "Koneksi terputus. Rahasia mungkin sudah diganti tanpa sempat tampil. Putar ulang sekali lagi untuk mendapat yang baru; rahasia lama bisa langsung berhenti berlaku.";

/**
 * Putar ulang rahasia (spec §5.9.8), then the new secret once. Offered by itself after the URL changed
 * (`urlChanged`): the receiver at the old address still holds this secret, so "now" is ticked there.
 */
export function RotateSecretDialog({
  webhook: w,
  urlChanged = false,
  onClose,
  onCloseAutoFocus,
}: {
  webhook: WebhookDTO;
  urlChanged?: boolean;
  onClose: (rotated: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const sheet = useSheetProps();
  const [immediate, setImmediate] = useState(urlChanged);
  const [out, setOut] = useState<{ secret: string; previous_valid_until: string | null } | null>(null);
  const revealed = useRef(false);
  const { busy, error, run } = useWebhookAction(w.project_id, LOST);

  if (out) {
    return (
      <WebhookSecret secret={out.secret} title="Rahasia baru" onDone={() => onClose(true)} onCloseAutoFocus={onCloseAutoFocus}>
        <p className="text-sm font-semibold">
          {out.previous_valid_until ? `Rahasia lama tetap berlaku sampai ${formatJakarta(out.previous_valid_until)}.` : "Rahasia lama sudah tidak berlaku. Perbarui penerima sekarang."}
        </p>
      </WebhookSecret>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose(false)}
      onCloseAutoFocus={(e) => (revealed.current ? e.preventDefault() : onCloseAutoFocus(e))}
      title="Putar ulang rahasia webhook?"
      {...sheet}
    >
      <div className="mt-4 flex flex-col gap-4 max-md:mt-0 max-md:flex-1">
        {urlChanged && (
          <p className="rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg">
            URL sudah diubah. Penerima di alamat lama masih memegang rahasia ini, jadi sebaiknya putar rahasia sekarang.
          </p>
        )}
        <div className="flex flex-col gap-1">
          <p>Rahasia lama tetap berlaku 24 jam supaya Anda sempat memperbarui penerima.</p>
          <p className="text-sm text-muted">Bila diputar dua kali dalam 24 jam, rahasia yang pertama langsung berhenti berlaku.</p>
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9">
          <input type="checkbox" checked={immediate} onChange={(e) => setImmediate(e.target.checked)} className="size-4 shrink-0 accent-[var(--color-accent-text)]" />
          Rahasia bocor: hentikan rahasia lama sekarang
        </label>
        <FormError message={error} />
        <div className="flex justify-end gap-2 max-md:mt-auto max-md:*:flex-1">
          <Button variant="secondary" onClick={() => onClose(false)} disabled={busy !== null}>
            Batal
          </Button>
          <Button
            variant="danger"
            loading={busy !== null}
            onClick={() =>
              void run(
                "rotate",
                () => rotateSecret(w.id, immediate),
                (res) => {
                  revealed.current = true;
                  setOut(res);
                },
              )
            }
          >
            Putar ulang
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
