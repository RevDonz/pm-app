"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

export default function ResetRequestPage() {
  const emailRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (!email.trim()) {
      setFieldError("Email wajib diisi");
      emailRef.current?.focus();
      return;
    }
    setFieldError(null);
    setBusy(true);
    try {
      await apiFetch("/api/auth/password-reset", {
        method: "POST",
        json: { email: email.trim() },
        mutationId: newMutationId(),
      });
      setSent(true);
    } catch (err) {
      // Only throttling/outage are surfaced; the answer never reveals whether the email exists.
      setError(err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.");
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-xl font-bold">Cek email Anda</h1>
        <p role="status" className="text-base">
          Jika email terdaftar, kami sudah mengirim tautan atur ulang.
        </p>
        <Link href="/login" className="text-sm font-semibold text-accent-text hover:underline">
          Kembali ke halaman masuk
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <h1 className="text-xl font-bold">Lupa password</h1>
      <p className="text-sm text-muted">Masukkan email akun Anda. Kami kirim tautan untuk mengatur ulang password.</p>
      <FormError message={error} />
      <Input
        ref={emailRef}
        label="Email"
        type="email"
        autoComplete="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={fieldError}
      />
      <Button type="submit" size="lg" loading={busy}>
        Kirim tautan
      </Button>
      <Link href="/login" className="text-center text-sm font-semibold text-accent-text hover:underline">
        Kembali ke halaman masuk
      </Link>
    </form>
  );
}
