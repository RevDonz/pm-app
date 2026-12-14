"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { LAST_ADMIN_MESSAGE, isLastAdmin, roleErrorMessage } from "@/lib/members";
import { meKey, usersKey, useUsers } from "@/lib/queries";
import type { Role, User } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { AdminTabs } from "@/components/admin/AdminTabs";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Terjadi kesalahan. Coba lagi.");

export default function MembersPage() {
  const me = useUser();
  if (me.role !== "admin") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold">
        Anda tidak punya akses
      </p>
    );
  }
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <AdminTabs />
      <Members />
    </div>
  );
}

function Members() {
  const me = useUser();
  const users = useUsers();
  const [target, setTarget] = useState<User | null>(null);
  const [demoting, setDemoting] = useState<{ user: User; select: HTMLSelectElement } | null>(null);

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <h1 className="text-2xl font-bold">Anggota</h1>

      <InviteForm />

      <section aria-labelledby="daftar" className="flex flex-col gap-3">
        <h2 id="daftar" className="text-lg font-semibold">
          Anggota aktif
        </h2>
        {users.isPending && (
          <p role="status" className="text-muted">
            Memuat anggota…
          </p>
        )}
        {users.isError && (
          <div className="flex flex-col items-start gap-2">
            <p role="alert" className="font-semibold text-danger">
              {msg(users.error)}
            </p>
            <Button onClick={() => users.refetch()} loading={users.isFetching}>
              Coba lagi
            </Button>
          </div>
        )}
        {users.data && (
          <ul className="divide-y divide-border rounded-card border border-border bg-surface">
            {users.data.map((u) => (
              <MemberRow
                key={u.id}
                user={u}
                isMe={u.id === me.id}
                lastAdmin={isLastAdmin(users.data, u)}
                onDeactivate={() => setTarget(u)}
                onAskDemoteSelf={(select) => setDemoting({ user: u, select })}
              />
            ))}
          </ul>
        )}
      </section>

      {target && <DeactivateDialog user={target} onClose={() => setTarget(null)} />}
      {demoting && <DemoteSelfDialog user={demoting.user} returnFocus={demoting.select} onClose={() => setDemoting(null)} />}
    </div>
  );
}

function MemberRow({
  user: u,
  isMe,
  lastAdmin,
  onDeactivate,
  onAskDemoteSelf,
}: {
  user: User;
  isMe: boolean;
  lastAdmin: boolean;
  onDeactivate: () => void;
  onAskDemoteSelf: (select: HTMLSelectElement) => void;
}) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Shown while the PATCH is in flight; null = follow the server's value.
  const [pending, setPending] = useState<Role | null>(null);
  const selectRef = useRef<HTMLSelectElement>(null);

  async function change(role: Role) {
    if (role === u.role || busy) return;
    setError(null);
    if (isMe && role === "member") return onAskDemoteSelf(selectRef.current!);
    setBusy(true);
    setPending(role);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(u.id)}`, { method: "PATCH", json: { role }, mutationId: newMutationId() });
      await qc.invalidateQueries({ queryKey: usersKey });
    } catch (err) {
      setPending(null);
      setError(roleErrorMessage(err));
      if (err instanceof ApiError && err.status === 403) await qc.invalidateQueries({ queryKey: meKey });
      await qc.invalidateQueries({ queryKey: usersKey });
    } finally {
      setPending(null);
      setBusy(false);
    }
  }

  const hintId = `hint-${u.id}`;
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-2">
      <Avatar name={u.name} color={u.avatar_color} />
      {/* Phones: avatar and name fill the first line (2rem avatar + 0.75rem gap); the role select and
          Nonaktifkan wrap to the second, under the name, so the name is never cut to one letter. */}
      <div className="flex min-w-0 flex-1 flex-col max-md:basis-[calc(100%-2.75rem)]">
        <span className="truncate font-semibold">
          {u.name}
          {isMe && <span className="font-normal text-muted"> (Anda)</span>}
        </span>
        <span className="truncate text-sm text-muted">{u.email}</span>
      </div>
      <select
        ref={selectRef}
        aria-label={`Peran ${u.name}`}
        aria-describedby={lastAdmin || error ? hintId : undefined}
        value={pending ?? u.role}
        aria-busy={busy}
        onChange={(e) => change(e.target.value as Role)}
        className={`min-h-11 rounded-control border border-border-strong bg-surface px-3 text-base max-md:ml-11 md:min-h-9${busy ? " opacity-60" : ""}`}
      >
        <option value="admin">Admin</option>
        <option value="member" disabled={lastAdmin}>
          Anggota
        </option>
      </select>
      {!isMe && (
        <Button variant="secondary" aria-label={`Nonaktifkan ${u.name}`} onClick={onDeactivate} disabled={lastAdmin}>
          Nonaktifkan
        </Button>
      )}
      {(lastAdmin || error) && (
        <div id={hintId} className="flex w-full flex-col gap-1 text-sm">
          {lastAdmin && <p className="text-muted">{LAST_ADMIN_MESSAGE}</p>}
          {error && (
            <p role="alert" className="font-semibold text-danger">
              {error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function DemoteSelfDialog({ user, returnFocus, onClose }: { user: User; returnFocus: HTMLSelectElement; onClose: () => void }) {
  const qc = useQueryClient();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(user.id)}`, { method: "PATCH", json: { role: "member" }, mutationId: newMutationId() });
      // Leave first: updating `me` while still on this page would flash "Anda tidak punya akses".
      router.replace("/");
      void qc.invalidateQueries({ queryKey: meKey });
      void qc.invalidateQueries({ queryKey: usersKey });
    } catch (err) {
      setError(roleErrorMessage(err));
      // 403: someone already demoted us; the page must fall to the no-access view.
      if (err instanceof ApiError && err.status === 403) await qc.invalidateQueries({ queryKey: meKey });
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus.focus();
      }}
      title="Turunkan peran Anda jadi Anggota?"
      description="Anda tidak bisa lagi mengelola anggota dan pengaturan. Admin lain bisa mengembalikannya."
    >
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Batal
          </Button>
          <Button variant="danger" onClick={confirm} loading={busy}>
            Ya, turunkan
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function InviteForm() {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setSent(null);
    const addr = email.trim();
    if (!addr) return setError("Email wajib diisi");
    setBusy(true);
    try {
      await apiFetch("/api/invites", { method: "POST", json: { email: addr, role }, mutationId: newMutationId() });
      setSent(addr);
      setEmail("");
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="undang" className="flex flex-col gap-3">
      <h2 id="undang" className="text-lg font-semibold">
        Undang anggota
      </h2>
      <form onSubmit={submit} noValidate className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
        <Input label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
        <div className="flex flex-col gap-1">
          <label htmlFor="invite-role" className="text-sm font-semibold">
            Peran
          </label>
          <select
            id="invite-role"
            value={role}
            onChange={(e) => setRole(e.target.value as Role)}
            className="min-h-11 rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10"
          >
            <option value="member">Anggota</option>
            <option value="admin">Admin</option>
          </select>
        </div>
        <FormError message={error} />
        {sent && (
          <p role="status" className="rounded-control bg-success-bg px-3 py-2 text-sm font-semibold text-success">
            Undangan dibuat untuk {sent}. Email dikirim di latar belakang.
          </p>
        )}
        <div>
          <Button type="submit" loading={busy}>
            Kirim undangan
          </Button>
        </div>
      </form>
    </section>
  );
}

function DeactivateDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/users/${encodeURIComponent(user.id)}`, { method: "DELETE", mutationId: newMutationId() });
      await qc.invalidateQueries({ queryKey: usersKey });
      onClose();
    } catch (err) {
      setError(err instanceof ApiError && err.code === "cannot_deactivate_self" ? "Anda tidak bisa menonaktifkan diri sendiri" : roleErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose()}
      title="Nonaktifkan anggota"
      description={`Nonaktifkan ${user.name}? Ia akan langsung keluar dari semua perangkat.`}
    >
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Batal
          </Button>
          <Button variant="danger" onClick={confirm} loading={busy}>
            Nonaktifkan
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
