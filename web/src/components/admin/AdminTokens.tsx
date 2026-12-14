"use client";

import { KeyRound } from "lucide-react";
import { useRef, useState } from "react";
import { useAdminTokens, type AdminTokenDTO } from "@/lib/apiTokens";
import { RevokeTokenDialog } from "@/components/settings/RevokeTokenDialog";
import { TokenListSkeleton, TokenTable } from "@/components/settings/TokenTable";
import { useReturnFocus } from "@/components/settings/useReturnFocus";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";

/** Pengaturan › Semua token (spec §5.8.5): every active token of the organisation, with its owner. */
export function AdminTokens() {
  const query = useAdminTokens();
  const [revoking, setRevoking] = useState<AdminTokenDTO | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { openedBy, toHeading, onCloseAutoFocus } = useReturnFocus(heading);

  return (
    <div className="flex flex-col gap-4">
      <h2 ref={heading} tabIndex={-1} className="self-start text-lg font-semibold">
        Semua token API
      </h2>
      {query.isPending && <TokenListSkeleton />}
      {query.isError && !query.data && <LoadFailed title="Token tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} />}
      {query.data?.length === 0 && <EmptyState icon={KeyRound} text="Belum ada token API di organisasi ini." />}
      {query.data && query.data.length > 0 && (
        <TokenTable
          admin
          tokens={query.data}
          label="Token aktif"
          onRevoke={(t, button) => {
            openedBy(button);
            setRevoking(t);
          }}
        />
      )}
      {revoking && (
        <RevokeTokenDialog
          token={revoking}
          owner={revoking.user.name}
          onClose={(revoked) => {
            if (revoked) toHeading();
            setRevoking(null);
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
    </div>
  );
}
