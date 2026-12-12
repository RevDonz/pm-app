"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { revokeToken, tokensKey, type TokenDTO } from "@/lib/apiTokens";
import { isLostAnswer, type ApiError } from "@/lib/api";
import { showSnackbar } from "@/lib/snackbar";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";

/** "Cabut token …?" (spec §5.8.5): an own token, or (`owner`) anyone's through the admin endpoint. */
export function RevokeTokenDialog({
  token,
  owner,
  onClose,
  onCloseAutoFocus,
}: {
  token: TokenDTO;
  owner?: string;
  onClose: (revoked: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await revokeToken(token.id, owner !== undefined);
      showSnackbar({ text: `Token "${token.name}" dicabut.` });
      void qc.invalidateQueries({ queryKey: tokensKey });
      onClose(true);
    } catch (err) {
      sending.current = false;
      setBusy(false);
      setError(isLostAnswer(err) ? "Koneksi terputus. Token mungkin belum dicabut. Coba lagi." : (err as ApiError).message);
      void qc.invalidateQueries({ queryKey: tokensKey });
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose(false)}
      onCloseAutoFocus={onCloseAutoFocus}
      title={owner === undefined ? `Cabut token "${token.name}"?` : `Cabut token "${token.name}" milik ${owner}?`}
      description="Skrip yang memakainya langsung berhenti bekerja."
      className="wrap-anywhere"
    >
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onClose(false)} disabled={busy}>
            Batal
          </Button>
          <Button variant="danger" onClick={() => void confirm()} loading={busy}>
            Cabut token
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
