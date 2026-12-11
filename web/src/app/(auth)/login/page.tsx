"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { resetUploads } from "@/lib/attachments";
import { clearAllDrafts } from "@/lib/descriptionDraft";
import { clearAllRecent } from "@/lib/recentItems";
import { meKey } from "@/lib/queries";
import { safeNext } from "@/lib/safe-next";
import type { User } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  // Arriving here means signed out: drop anything cached for the previous session.
  useEffect(() => {
    qc.clear();
    resetUploads(); // Task 29: uploads in flight of the previous session
    clearAllDrafts();
    clearAllRecent(); // Task 36: the palette's recent task keys
  }, [qc]);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const errs: typeof fieldErrors = {};
    if (!email.trim()) errs.email = "Email wajib diisi";
    if (!password) errs.password = "Password wajib diisi";
    setFieldErrors(errs);
    setError(null);
    if (errs.email) return emailRef.current?.focus();
    if (errs.password) return passwordRef.current?.focus();

    setBusy(true);
    try {
      const { user } = await apiFetch<{ user: User }>("/api/auth/login", {
        method: "POST",
        json: { email: email.trim(), password },
        mutationId: newMutationId(),
      });
      qc.setQueryData(meKey, user);
      router.replace(safeNext(params.get("next")));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
      <h1 className="text-xl font-bold">Masuk</h1>
      {params.get("reset") === "ok" && (
        <p role="status" className="rounded-control bg-success-bg px-3 py-2 text-sm font-semibold text-success">
          Password berhasil diubah. Silakan masuk dengan password baru.
        </p>
      )}
      <FormError message={error} />
      <Input
        ref={emailRef}
        label="Email"
        type="email"
        autoComplete="username"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={fieldErrors.email}
      />
      <Input
        ref={passwordRef}
        label="Password"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={fieldErrors.password}
      />
      <Button type="submit" size="lg" loading={busy}>
        Masuk
      </Button>
      <Link href="/reset-password" className="text-center text-sm font-semibold text-accent-text hover:underline">
        Lupa password?
      </Link>
    </form>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
