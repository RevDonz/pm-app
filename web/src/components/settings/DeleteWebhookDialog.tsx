"use client";

import { ApiError } from "@/lib/api";
import { showSnackbar } from "@/lib/snackbar";
import { deleteWebhook, hostOf, type WebhookDTO } from "@/lib/webhooks";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { useWebhookAction } from "./useWebhookAction";

/** "Hapus webhook ke {host}?" One that is already gone counts as deleted. */
export function DeleteWebhookDialog({ webhook: w, onClose, onCloseAutoFocus }: { webhook: WebhookDTO; onClose: (deleted: boolean) => void; onCloseAutoFocus: (event: Event) => void }) {
  const { busy, error, run } = useWebhookAction(w.project_id);
  const confirm = () =>
    run(
      "delete",
      () =>
        deleteWebhook(w.id).catch((err) => {
          if (!(err instanceof ApiError && err.code === "webhook_not_found")) throw err;
        }),
      () => {
        showSnackbar({ text: "Webhook dihapus." });
        onClose(true);
      },
    );
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose(false)}
      onCloseAutoFocus={onCloseAutoFocus}
      title={`Hapus webhook ke ${hostOf(w.url)}?`}
      description="Event berikutnya tidak akan dikirim."
      className="wrap-anywhere"
    >
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onClose(false)} disabled={busy !== null}>
            Batal
          </Button>
          <Button variant="danger" onClick={() => void confirm()} loading={busy !== null}>
            Hapus
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
