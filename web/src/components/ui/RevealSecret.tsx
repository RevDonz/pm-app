"use client";

import { Check, Copy } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

export interface RevealSecretProps {
  secret: string;
  title: string;
  /** Above the box: "Salin token ini sekarang. Token tidak akan ditampilkan lagi." */
  intro: string;
  /** Announced once copied: "Token disalin." */
  copiedText: string;
  /** The body of "Tutup tanpa menyalin?": what losing this secret costs. */
  warning: string;
  /** Closed for good. The caller drops the secret here; it must hold it in component state only. */
  onDone: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** Below the box, above Selesai (an example, what to do next). */
  children?: ReactNode;
}

/**
 * A secret shown once (spec G88): a new API token, a webhook's signing secret. A click beside the dialog
 * never closes it; Esc, × and Selesai ask "Tutup tanpa menyalin?" until the secret was copied, with Salin or
 * by hand. Without clipboard access (http, a refused permission) the text is selected, ready for Ctrl+C.
 */
export function RevealSecret({ secret, title, intro, copiedText, warning, onDone, onCloseAutoFocus, children }: RevealSecretProps) {
  const sheet = useSheetProps();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);

  async function copy() {
    try {
      // No `?.`: a missing clipboard (http) must land in the catch like a refused one.
      await navigator.clipboard.writeText(secret);
      setFailed(false);
      setCopied(true);
    } catch {
      setFailed(true);
      if (box.current) window.getSelection()?.selectAllChildren(box.current);
    }
  }
  const close = () => (copied ? onDone() : setAsking(true));

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      closeOnOutside={false}
      title={title}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        copyButton.current?.focus();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      {...sheet}
      className={sheet.variant === "sheet" ? sheet.className : "md:max-h-[calc(100dvh-4rem)] md:max-w-lg md:overflow-y-auto"}
    >
      <div className="mt-4 flex flex-col gap-4 max-md:mt-0 max-md:flex-1">
        <div className="flex flex-col gap-2">
          <p>{intro}</p>
          <code
            ref={box}
            data-secret=""
            // Copied by hand: only when the whole secret was selected.
            onCopy={() => {
              if (window.getSelection()?.toString().includes(secret)) {
                setFailed(false);
                setCopied(true);
              }
            }}
            className="select-all break-all rounded-control border border-border-strong bg-bg px-3 py-2 font-mono text-base"
          >
            {secret}
          </code>
          <div className="flex flex-wrap items-center gap-3">
            <Button ref={copyButton} onClick={() => void copy()} className="max-md:w-full">
              <Copy aria-hidden className="size-4" />
              Salin
            </Button>
            <p role="status" className="flex items-center gap-1.5 text-sm font-semibold text-success">
              {copied && (
                <>
                  <Check aria-hidden className="size-4" />
                  {copiedText}
                </>
              )}
            </p>
          </div>
          {failed && (
            <p role="alert" className="text-sm font-semibold text-danger">
              Tidak bisa menyalin otomatis. Teks di atas sudah dipilih: tekan Ctrl+C, atau tahan teks itu lalu pilih Salin.
            </p>
          )}
        </div>
        {children}
        <div className="flex justify-end max-md:mt-auto">
          <Button variant={copied ? "primary" : "secondary"} onClick={close} className="max-md:w-full">
            Selesai
          </Button>
        </div>
      </div>

      <Dialog
        open={asking}
        onOpenChange={setAsking}
        closeButton={false}
        title="Tutup tanpa menyalin?"
        description={warning}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          copyButton.current?.focus();
        }}
      >
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setAsking(false)}>
            Kembali
          </Button>
          <Button variant="danger" onClick={onDone}>
            Tutup
          </Button>
        </div>
      </Dialog>
    </Dialog>
  );
}
