"use client";

import { useId, useState } from "react";
import { ApiError } from "@/lib/api";
import { showSnackbar } from "@/lib/snackbar";
import { pendingCount, resumeWebhook, type WebhookDTO } from "@/lib/webhooks";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { useWebhookAction } from "./useWebhookAction";

/**
 * Lanjutkan pengiriman (spec §5.9.8). An owner without access cannot carry on: "Jadikan saya pemilik webhook"
 * is ticked and locked then, with the URL the data goes to. Only `owner_lost` says so beforehand; for a
 * paused or failing webhook the api's 409 webhook_owner_lost does, and the dialog turns into the same.
 */
export function ResumeWebhookDialog({ webhook: w, onClose, onCloseAutoFocus }: { webhook: WebhookDTO; onClose: (resumed: boolean) => void; onCloseAutoFocus: (event: Event) => void }) {
  const sheet = useSheetProps();
  const urlId = useId();
  const [from, setFrom] = useState<"cursor" | "now">("cursor");
  const [ownerLost, setOwnerLost] = useState(w.state === "owner_lost");
  const { busy, error, run } = useWebhookAction(w.project_id);
  // The api paused these itself and asks for a look first.
  const check = w.state === "paused" && (w.paused_reason === "restore" || w.paused_reason === "owner_reset");

  const confirm = () =>
    run(
      "resume",
      () => resumeWebhook(w.id, w.pending === 0 ? "cursor" : from, ownerLost),
      () => {
        showSnackbar({ text: "Pengiriman dilanjutkan." });
        onClose(true);
      },
      (err) => {
        if (err instanceof ApiError && err.code === "webhook_owner_lost") setOwnerLost(true);
      },
    );

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose(false)} onCloseAutoFocus={onCloseAutoFocus} title="Lanjutkan pengiriman" {...sheet}>
      <div className="mt-4 flex flex-col gap-4 max-md:mt-0 max-md:flex-1">
        {w.pending === 0 ? (
          <p>Tidak ada event yang tertunda. Event berikutnya langsung dikirim.</p>
        ) : (
          <fieldset>
            <legend className="sr-only">Event yang tertunda</legend>
            <Option checked={from === "cursor"} onChange={() => setFrom("cursor")}>
              Kirim {pendingCount(w.pending)} event yang tertunda
            </Option>
            <Option checked={from === "now"} onChange={() => setFrom("now")} hint="Penerima akan mendapat event webhook.gap.">
              Lewati event yang tertunda dan mulai dari sekarang
            </Option>
          </fieldset>
        )}
        {(ownerLost || check) && (
          <div className="flex flex-col gap-2 rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg">
            <p id={urlId}>
              Data proyek ini akan dikirim ke <span className="font-semibold break-all">{w.url}</span>.{" "}
              {ownerLost ? "Alamat itu dipilih pemilik lama: lanjutkan hanya bila Anda mengenalinya." : "Lanjutkan hanya bila Anda mengenali alamat itu."}
            </p>
            {w.paused_reason === "restore" && <p>Putar ulang rahasia dulu: rahasia yang diganti setelah backup ikut kembali ke yang lama.</p>}
          </div>
        )}
        {ownerLost && (
          <label className="flex min-h-11 items-center gap-2 font-semibold md:min-h-9">
            <input type="checkbox" checked readOnly disabled aria-describedby={urlId} className="size-4 shrink-0 accent-[var(--color-accent-text)]" />
            Jadikan saya pemilik webhook
          </label>
        )}
        <FormError message={error} />
        <div className="flex justify-end gap-2 max-md:mt-auto max-md:*:flex-1">
          <Button variant="secondary" onClick={() => onClose(false)} disabled={busy !== null}>
            Batal
          </Button>
          <Button onClick={() => void confirm()} loading={busy !== null}>
            Lanjutkan
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Option({ checked, onChange, hint, children }: { checked: boolean; onChange: () => void; hint?: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <div className="py-1">
      <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-8">
        <input type="radio" name="resume-from" checked={checked} onChange={onChange} aria-describedby={hint ? id : undefined} className="size-4 shrink-0 accent-[var(--color-accent-text)]" />
        <span>{children}</span>
      </label>
      {hint && (
        <p id={id} className="ml-6 text-sm text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}
