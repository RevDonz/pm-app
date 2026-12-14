"use client";

import type { ReactNode } from "react";
import { formatJakarta } from "@/lib/activity";
import { expiresText, lastUsedText, scopeText, tokenProjectsText, type AdminTokenDTO, type TokenDTO } from "@/lib/apiTokens";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow } from "@/lib/useNow";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";

const TH = "px-3 py-2 text-left text-sm font-semibold text-muted";
const TD = "px-3 py-2 align-top";
// "1440 full, 1024 in the second line" (spec §5.8.5): from 1280 px up there is room for the columns.
const WIDE_ONLY = "max-xl:hidden";

const isAdminRow = (t: TokenDTO | AdminTokenDTO): t is AdminTokenDTO => "user" in t;
const revokeLabel = (t: TokenDTO | AdminTokenDTO) => `Cabut token "${t.name}"${isAdminRow(t) ? ` milik ${t.user.name}` : ""}`;

/**
 * Active tokens (Pengaturan and Pengaturan › Semua token): a table, its Proyek and Kedaluwarsa columns moving under
 * the name below 1280 px; cards on phones. `admin` adds Pemilik and IP terakhir.
 */
export function TokenTable<T extends TokenDTO | AdminTokenDTO>({ tokens, admin = false, label, onRevoke }: { tokens: T[]; admin?: boolean; label: string; onRevoke: (token: T, button: HTMLElement) => void }) {
  const now = useNow();
  const phone = useMediaQuery("(max-width: 767px)");
  const used = (t: TokenDTO) => <span title={t.last_used_at ? formatJakarta(t.last_used_at) : undefined}>{lastUsedText(t.last_used_at, now)}</span>;
  const revoke = (t: T, className?: string) => (
    <Button variant="secondary" aria-label={revokeLabel(t)} onClick={(e) => onRevoke(t, e.currentTarget)} className={className}>
      Cabut
    </Button>
  );

  if (phone) {
    return (
      <ul aria-label={label} className="flex flex-col gap-3">
        {tokens.map((t) => (
          <li key={t.id} className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
            <TokenName token={t} />
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
              {isAdminRow(t) && (
                <Fact name="Pemilik">
                  {t.user.name} <span className="text-muted wrap-anywhere">({t.user.email})</span>
                </Fact>
              )}
              <Fact name="Akses">{scopeText(t.scope)}</Fact>
              <Fact name="Proyek">{tokenProjectsText(t)}</Fact>
              <Fact name="Terakhir dipakai">{used(t)}</Fact>
              {isAdminRow(t) && <Fact name="IP terakhir">{t.last_used_ip ?? "–"}</Fact>}
              <Fact name="Kedaluwarsa">{expiresText(t)}</Fact>
            </dl>
            {revoke(t)}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="overflow-x-auto rounded-card border border-border bg-surface">
      <table aria-label={label} className="w-full">
        <thead className="border-b border-border">
          <tr>
            <th scope="col" className={TH}>Nama</th>
            {admin && <th scope="col" className={TH}>Pemilik</th>}
            <th scope="col" className={TH}>Akses</th>
            <th scope="col" className={`${TH} ${WIDE_ONLY}`}>Proyek</th>
            <th scope="col" className={TH}>Terakhir dipakai</th>
            {admin && <th scope="col" className={TH}>IP terakhir</th>}
            <th scope="col" className={`${TH} ${WIDE_ONLY}`}>Kedaluwarsa</th>
            <th scope="col" className={TH}>
              <span className="sr-only">Tindakan</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {tokens.map((t) => (
            <tr key={t.id}>
              <td className={TD}>
                <TokenName token={t} />
                <p className="mt-1 text-sm text-muted wrap-anywhere xl:hidden">
                  {tokenProjectsText(t)} · Kedaluwarsa {expiresText(t)}
                </p>
              </td>
              {isAdminRow(t) && (
                <td className={TD}>
                  {/* The width sits on a box inside: a cell's own min-width does nothing in an auto table. */}
                  <div className="min-w-44 wrap-break-word">
                    <p>{t.user.name}</p>
                    <p className="text-sm text-muted">{t.user.email}</p>
                  </div>
                </td>
              )}
              <td className={`${TD} whitespace-nowrap`}>{scopeText(t.scope)}</td>
              <td className={`${TD} ${WIDE_ONLY} wrap-anywhere`}>{tokenProjectsText(t)}</td>
              <td className={`${TD} whitespace-nowrap`}>{used(t)}</td>
              {isAdminRow(t) && (
                <td className={`${TD} text-sm tabular-nums`}>
                  <div className="min-w-32 wrap-break-word">{t.last_used_ip ?? "–"}</div>
                </td>
              )}
              <td className={`${TD} ${WIDE_ONLY} whitespace-nowrap`}>{expiresText(t)}</td>
              <td className={`${TD} text-right`}>{revoke(t)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Its name over its first characters, "pm_AbC123…": enough to find it in a script, useless to anyone else. */
export function TokenName({ token }: { token: TokenDTO }) {
  return (
    <div className="min-w-0">
      <p className="font-semibold wrap-anywhere">{token.name}</p>
      <p className="font-mono text-xs text-muted">{token.prefix}…</p>
    </div>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{name}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </>
  );
}

/** Three rows while the list loads. */
export function TokenListSkeleton() {
  return (
    <div role="status" aria-label="Memuat token" className="divide-y divide-border rounded-card border border-border bg-surface">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-4 px-3 py-3">
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-40 max-w-full rounded-control" />
            <Skeleton className="h-3 w-24 rounded-control" />
          </div>
          <Skeleton className="h-9 w-20 rounded-control" />
        </div>
      ))}
    </div>
  );
}
