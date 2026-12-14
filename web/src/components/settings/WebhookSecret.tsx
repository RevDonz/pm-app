"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { RevealSecret } from "@/components/ui/RevealSecret";

/** Placeholders only: the real secret is never part of an example. */
const VERIFY = `// Node. Header: X-PM-Signature: t=…,v1=… (bisa lebih dari satu v1)
const mac = createHmac("sha256", process.env.WEBHOOK_SECRET)
  .update(\`\${t}.\${rawBody}\`)
  .digest();
const ok = v1s.some((v1) => {
  const got = Buffer.from(v1, "hex");
  return got.length === mac.length && timingSafeEqual(got, mac);
});`;

/** A webhook's signing secret, once: after adding it and after Putar ulang rahasia (spec §5.9.8, G88). */
export function WebhookSecret({
  secret,
  title,
  onDone,
  onCloseAutoFocus,
  children,
}: {
  secret: string;
  title: string;
  onDone: () => void;
  onCloseAutoFocus: (event: Event) => void;
  /** Above the example. */
  children?: ReactNode;
}) {
  return (
    <RevealSecret
      secret={secret}
      title={title}
      intro="Rahasia penanda tangan. Salin sekarang; tidak akan ditampilkan lagi."
      copiedText="Rahasia disalin."
      warning="Rahasia ini tidak bisa ditampilkan lagi. Anda harus memutar ulang rahasia webhook untuk mendapat yang baru."
      onDone={onDone}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {children}
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold">Contoh verifikasi</p>
        <pre tabIndex={0} role="region" aria-label="Contoh verifikasi" className="overflow-x-auto rounded-control bg-bg px-3 py-2 font-mono text-xs">
          {VERIFY}
        </pre>
        <p className="text-sm text-muted">
          Tolak juga bila t berselisih lebih dari 5 menit.{" "}
          <Link href="/docs/api#webhook" target="_blank" className="font-semibold text-accent-text underline underline-offset-2">
            Contoh lengkap<span className="sr-only"> (tab baru)</span>
          </Link>
        </p>
      </div>
    </RevealSecret>
  );
}
