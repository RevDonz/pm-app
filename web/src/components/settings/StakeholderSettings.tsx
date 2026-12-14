"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { checkName } from "@/lib/requester";
import { EMAIL } from "@/lib/quickadd";
import { stakeholdersKey, useStakeholders, type Stakeholder } from "@/lib/stakeholders";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Terjadi kesalahan. Coba lagi.");

/** Tab "Stakeholder" (admin only; the caller checks): the people who can be picked as a requester. */
export function StakeholderSettings() {
  const query = useStakeholders();
  const [editing, setEditing] = useState<Stakeholder | null>(null);
  const [deleting, setDeleting] = useState<Stakeholder | null>(null);
  // Where the focus goes after a delete: the button that opened the dialog is gone.
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const returnFocus = (e: Event) => {
    e.preventDefault();
    (opener.current?.isConnected ? opener.current : heading.current)?.focus();
  };

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2 ref={heading} tabIndex={-1} className="self-start text-lg font-semibold">
          Stakeholder
        </h2>
        <p className="text-sm text-muted">
          Orang yang bisa dipilih sebagai pemohon task. Mengubah atau menghapusnya tidak mengubah task yang sudah ada.
        </p>
      </div>

      <section aria-labelledby="tambah-stakeholder" className="flex flex-col gap-3">
        <h3 id="tambah-stakeholder" className="text-base font-semibold">
          Tambah stakeholder
        </h3>
        <StakeholderForm submitLabel="Tambah" />
      </section>

      <section aria-labelledby="daftar-stakeholder" className="flex flex-col gap-3">
        <h3 id="daftar-stakeholder" className="text-base font-semibold">
          Daftar stakeholder
        </h3>
        {query.isPending && (
          <p role="status" className="text-muted">
            Memuat stakeholder…
          </p>
        )}
        {query.isError && !query.data && <LoadFailed title="Stakeholder tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} />}
        {query.data?.length === 0 && <EmptyState icon={Users} text="Belum ada stakeholder." />}
        {query.data && query.data.length > 0 && (
          <ul aria-labelledby="daftar-stakeholder" className="divide-y divide-border rounded-card border border-border bg-surface">
            {query.data.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 px-4 py-2">
                <div className="flex min-w-0 flex-1 flex-col max-md:basis-full">
                  <span className="truncate font-semibold">{s.name}</span>
                  <span className="truncate text-sm text-muted">{s.email}</span>
                </div>
                <Button
                  variant="secondary"
                  aria-label={`Ubah ${s.name}`}
                  onClick={(e) => {
                    opener.current = e.currentTarget;
                    setEditing(s);
                  }}
                >
                  Ubah
                </Button>
                <Button
                  variant="secondary"
                  aria-label={`Hapus ${s.name}`}
                  onClick={(e) => {
                    opener.current = e.currentTarget;
                    setDeleting(s);
                  }}
                >
                  Hapus
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {editing && (
        <Dialog open onOpenChange={(o) => !o && setEditing(null)} title="Ubah stakeholder" onCloseAutoFocus={returnFocus}>
          <div className="mt-4">
            <StakeholderForm entry={editing} submitLabel="Simpan" onDone={() => setEditing(null)} />
          </div>
        </Dialog>
      )}
      {deleting && <DeleteDialog entry={deleting} onClose={() => setDeleting(null)} onCloseAutoFocus={returnFocus} />}
    </div>
  );
}

/** Adds an entry, or changes `entry`. */
function StakeholderForm({ entry, submitLabel, onDone }: { entry?: Stakeholder; submitLabel: string; onDone?: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(entry?.name ?? "");
  const [email, setEmail] = useState(entry?.email ?? "");
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setAdded(null);
    const n = name.trim();
    const addr = email.trim().toLowerCase();
    const next = {
      name: n === "" ? "Nama wajib diisi" : checkName(n)?.replace("Nama pemohon", "Nama") ?? undefined,
      email: EMAIL.test(addr) ? undefined : "Format email tidak valid",
    };
    setErrors(next);
    if (next.name || next.email) return;
    setBusy(true);
    try {
      await apiFetch(entry ? `/api/stakeholders/${encodeURIComponent(entry.id)}` : "/api/stakeholders", {
        method: entry ? "PATCH" : "POST",
        json: { name: n, email: addr },
        mutationId: newMutationId(),
      });
      await qc.invalidateQueries({ queryKey: stakeholdersKey });
      if (onDone) return onDone();
      setName("");
      setEmail("");
      setAdded(n);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className={entry ? "flex flex-col gap-3" : "flex flex-col gap-3 rounded-card border border-border bg-surface p-4"}>
      <Input label="Nama" value={name} onChange={(e) => setName(e.target.value)} error={errors.name} autoComplete="off" maxLength={100} />
      <Input label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} error={errors.email} autoComplete="off" />
      <FormError message={error} />
      {added && (
        <p role="status" className="rounded-control bg-success-bg px-3 py-2 text-sm font-semibold text-success">
          {added} ditambahkan.
        </p>
      )}
      <div className={entry ? "flex justify-end" : undefined}>
        <Button type="submit" loading={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function DeleteDialog({ entry, onClose, onCloseAutoFocus }: { entry: Stakeholder; onClose: () => void; onCloseAutoFocus: (e: Event) => void }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/stakeholders/${encodeURIComponent(entry.id)}`, { method: "DELETE", mutationId: newMutationId() });
    } catch (err) {
      // Already gone is what was asked for.
      if (!(err instanceof ApiError && err.code === "stakeholder_not_found")) {
        setError(msg(err));
        setBusy(false);
        return;
      }
    }
    await qc.invalidateQueries({ queryKey: stakeholdersKey });
    onClose();
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      onCloseAutoFocus={onCloseAutoFocus}
      title="Hapus stakeholder"
      description={`Hapus ${entry.name} (${entry.email}) dari daftar? Task yang sudah ada tidak berubah.`}
    >
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Batal
          </Button>
          <Button variant="danger" onClick={confirm} loading={busy}>
            Hapus
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
