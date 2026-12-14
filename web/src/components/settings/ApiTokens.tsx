"use client";

import { KeyRound, Plus } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState } from "react";
import { inactiveText, useMyTokens, type TokenDTO } from "@/lib/apiTokens";
import { useAppName } from "@/components/brand/AppNameProvider";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { CreateTokenDialog } from "./CreateTokenDialog";
import { RevokeTokenDialog } from "./RevokeTokenDialog";
import { TokenListSkeleton, TokenName, TokenTable } from "./TokenTable";
import { useReturnFocus } from "./useReturnFocus";

/** Pengaturan › Token API (spec §5.8.5): your own personal API tokens. */
export function ApiTokens() {
  const query = useMyTokens();
  const appName = useAppName();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<TokenDTO | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { openedBy, toHeading, onCloseAutoFocus } = useReturnFocus(heading);
  const limitId = useId();

  const data = query.data;
  const active = data?.tokens.filter((t) => t.active) ?? [];
  const inactive = data?.tokens.filter((t) => !t.active) ?? [];
  const full = !!data && data.active_count >= data.max;
  const create = (
    <Button
      onClick={(e) => {
        openedBy(e.currentTarget);
        setCreating(true);
      }}
      disabled={full}
      aria-describedby={full ? limitId : undefined}
    >
      <Plus aria-hidden className="size-4" />
      Buat token
    </Button>
  );

  return (
    <section id="token-api" aria-labelledby="token-api-judul" className="flex scroll-mt-6 flex-col gap-3">
      <h2 ref={heading} tabIndex={-1} id="token-api-judul" className="self-start text-lg font-semibold">
        Token API
      </h2>
      <p className="max-w-xl text-sm text-muted">
        Token memungkinkan skrip dan integrasi memakai {appName} atas nama Anda, dengan hak akses Anda. Simpan token seperti password.{" "}
        <Link href="/docs/api" className="font-semibold text-accent-text underline underline-offset-2">
          Dokumentasi API
        </Link>
      </p>

      {query.isPending && <TokenListSkeleton />}
      {query.isError && !data && <LoadFailed title="Token tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} level={3} />}
      {data && (
        <>
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 md:min-h-9">
            <p className="text-sm font-semibold">
              {data.active_count} dari {data.max} token aktif
            </p>
            {active.length > 0 && create}
            {full && (
              <p id={limitId} className="basis-full text-sm text-muted">
                Cabut token yang tidak dipakai untuk membuat yang baru.
              </p>
            )}
          </div>
          {active.length > 0 ? (
            <TokenTable
              tokens={active}
              label="Token aktif"
              onRevoke={(t, button) => {
                openedBy(button);
                setRevoking(t);
              }}
            />
          ) : (
            <EmptyState icon={KeyRound} text={inactive.length > 0 ? "Belum ada token aktif." : "Belum ada token."} action={create} />
          )}
          {inactive.length > 0 && (
            <div className="flex flex-col gap-2">
              <h3 id="token-tidak-aktif" className="text-sm font-semibold text-muted">
                Tidak aktif (30 hari terakhir)
              </h3>
              <ul aria-labelledby="token-tidak-aktif" className="divide-y divide-border rounded-card border border-border bg-surface">
                {inactive.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2">
                    <TokenName token={t} />
                    <p className="text-sm text-muted">{inactiveText(t)}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <p className="text-sm text-muted">Mereset password mencabut semua token Anda.</p>

      {creating && (
        <CreateTokenDialog
          onClose={(created) => {
            if (created) toHeading();
            setCreating(false);
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
      {revoking && (
        <RevokeTokenDialog
          token={revoking}
          onClose={(revoked) => {
            if (revoked) toHeading();
            setRevoking(null);
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
    </section>
  );
}
