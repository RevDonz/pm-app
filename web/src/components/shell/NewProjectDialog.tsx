"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { projectsKey } from "@/lib/queries";
import { KEY_ERROR, suggestKey, validateKey } from "@/lib/projectKey";
import type { Project } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

const EMOJI_ERROR = "Emoji terlalu panjang";
const emojiOk = (s: string) => new TextEncoder().encode(s).length <= 16;

/** Admin-only dialog. On success the new board opens. */
export function NewProjectDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated?: () => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Proyek baru" description="Papan baru dengan kolom status standar.">
      <Form onDone={() => onOpenChange(false)} onCreated={onCreated} />
    </Dialog>
  );
}

function Form({ onDone, onCreated }: { onDone: () => void; onCreated?: () => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [emoji, setEmoji] = useState("📁");
  const [isPrivate, setIsPrivate] = useState(false);
  const [errors, setErrors] = useState<{ name?: string; key?: string; emoji?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function onName(v: string) {
    setName(v);
    if (!keyTouched) setKey(suggestKey(v));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setFormError(null);
    const errs: typeof errors = {};
    if (!name.trim()) errs.name = "Nama proyek wajib diisi";
    const keyErr = validateKey(key);
    if (keyErr) errs.key = KEY_ERROR;
    if (!emojiOk(emoji)) errs.emoji = EMOJI_ERROR;
    setErrors(errs);
    if (Object.keys(errs).length > 0) {
      const first = errs.name ? "np-name" : errs.key ? "np-key" : "np-emoji";
      document.getElementById(first)?.focus();
      return;
    }
    setBusy(true);
    try {
      const k = key.trim().toUpperCase();
      const p = await apiFetch<Project>("/api/projects", {
        method: "POST",
        json: { name: name.trim(), key: k, emoji: emoji.trim(), is_private: isPrivate },
        mutationId: newMutationId(),
      });
      // The board looks the project up in the list: have it there before navigating.
      qc.setQueryData<Project[]>(projectsKey, (cur) => (cur && !cur.some((x) => x.id === p.id) ? [...cur, p] : cur));
      void qc.invalidateQueries({ queryKey: projectsKey });
      onCreated?.();
      onDone();
      router.push(`/p/${encodeURIComponent(p.key)}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === "project_key_taken") {
        setErrors({ key: err.message });
        document.getElementById("np-key")?.focus();
      } else if (err instanceof ApiError && err.code === "invalid_project_key") {
        setErrors({ key: err.message });
      } else {
        setFormError(err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.");
      }
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-3">
      <Input id="np-name" label="Nama proyek" value={name} onChange={(e) => onName(e.target.value)} error={errors.name} maxLength={100} autoFocus />
      <Input
        id="np-key"
        label="Kode proyek"
        value={key}
        onChange={(e) => {
          setKeyTouched(true);
          setKey(e.target.value.toUpperCase());
        }}
        error={errors.key}
        hint="2–10 huruf/angka, diawali huruf. Dipakai di kunci task, mis. BIL-12."
        maxLength={10}
        autoCapitalize="characters"
        spellCheck={false}
      />
      <Input id="np-emoji" label="Emoji" value={emoji} onChange={(e) => setEmoji(e.target.value)} error={errors.emoji} />
      <label className="flex min-h-11 cursor-pointer items-start gap-3 py-1">
        <input
          type="checkbox"
          role="switch"
          checked={isPrivate}
          onChange={(e) => setIsPrivate(e.target.checked)}
          className="mt-1 size-5 accent-[var(--color-accent-text)]"
        />
        <span className="flex flex-col">
          <span className="font-semibold">Proyek privat</span>
          <span className="text-sm text-muted">Hanya anggota proyek yang bisa melihat</span>
        </span>
      </label>
      <FormError message={formError} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone} disabled={busy}>
          Batal
        </Button>
        <Button type="submit" loading={busy}>
          Buat proyek
        </Button>
      </div>
    </form>
  );
}
