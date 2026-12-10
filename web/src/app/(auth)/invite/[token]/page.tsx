"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { meKey } from "@/lib/queries";
import type { User } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

const INVALID = "Undangan tidak berlaku atau sudah kedaluwarsa";

export default function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const qc = useQueryClient();
  const nameRef = useRef<HTMLInputElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; password?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const invite = useQuery({
    queryKey: ["invite", token],
    queryFn: () => apiFetch<{ email: string }>(`/api/invites/${encodeURIComponent(token)}`),
    retry: false,
    staleTime: Infinity,
  });

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const errs: typeof fieldErrors = {};
    if (!name.trim()) errs.name = "Nama wajib diisi";
    if (password.length < 8) errs.password = "Password minimal 8 karakter";
    setFieldErrors(errs);
    if (errs.name) return nameRef.current?.focus();
    if (errs.password) return pwRef.current?.focus();

    setBusy(true);
    try {
      const { user } = await apiFetch<{ user: User }>(`/api/invites/${encodeURIComponent(token)}/accept`, {
        method: "POST",
        json: { name: name.trim(), password },
        mutationId: newMutationId(),
      });
      qc.setQueryData(meKey, user);
      router.replace("/");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.");
      setBusy(false);
    }
  }

  if (invite.isPending) {
    return (
      <p role="status" className="text-center text-muted">
        Memuat undangan…
      </p>
    );
  }
  if (invite.isError) {
    const gone = invite.error instanceof ApiError && invite.error.status === 404;
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-xl font-bold">Undangan</h1>
        <FormError message={gone ? INVALID : invite.error instanceof ApiError ? invite.error.message : "Terjadi kesalahan."} />
        <Link href="/login" className="text-center text-sm font-semibold text-accent-text hover:underline">
          Ke halaman masuk
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <h1 className="text-xl font-bold">Selamat datang!</h1>
      <p className="text-sm text-muted">
        Anda diundang sebagai <strong className="text-text">{invite.data.email}</strong>. Lengkapi data berikut untuk
        mulai.
      </p>
      <FormError message={error} />
      <Input
        ref={nameRef}
        label="Nama"
        autoComplete="name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        error={fieldErrors.name}
      />
      <Input
        ref={pwRef}
        label="Password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={fieldErrors.password}
        hint="Minimal 8 karakter."
      />
      <Button type="submit" size="lg" loading={busy}>
        Buat akun
      </Button>
    </form>
  );
}
