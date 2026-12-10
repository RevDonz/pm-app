"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

export default function ResetPage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const pwRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dead, setDead] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (password.length < 8) {
      setFieldError("Password minimal 8 karakter");
      pwRef.current?.focus();
      return;
    }
    setFieldError(null);
    setBusy(true);
    try {
      await apiFetch(`/api/auth/password-reset/${encodeURIComponent(token)}`, {
        method: "POST",
        json: { password },
        mutationId: newMutationId(),
      });
      router.replace("/login?reset=ok");
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.";
      if (err instanceof ApiError && err.status === 404) setDead(true);
      setError(message);
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <h1 className="text-xl font-bold">Atur ulang password</h1>
      <FormError message={error} />
      {dead ? (
        <Link href="/reset-password" className="text-center text-sm font-semibold text-accent-text hover:underline">
          Minta tautan baru
        </Link>
      ) : (
        <>
          <Input
            ref={pwRef}
            label="Password baru"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            error={fieldError}
            hint="Minimal 8 karakter."
          />
          <Button type="submit" size="lg" loading={busy}>
            Simpan password
          </Button>
        </>
      )}
    </form>
  );
}
