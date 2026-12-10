"use client";

import { useState } from "react";
import { ApiError } from "@/lib/api";
import type { ThemePref } from "@/lib/types";
import { useUpdateMe, type MePatch } from "@/lib/useUpdateMe";
import { useUser } from "@/lib/user-context";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";

const THEMES: Array<{ value: ThemePref; label: string }> = [
  { value: "light", label: "Terang" },
  { value: "dark", label: "Gelap" },
  { value: "system", label: "Ikuti sistem" },
];

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Terjadi kesalahan. Coba lagi.");

export default function SettingsPage() {
  const user = useUser();
  const update = useUpdateMe();
  const [name, setName] = useState(user.name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [prefError, setPrefError] = useState<string | null>(null);
  // While a save is in flight show what was chosen, so a controlled input never flickers back.
  const [choice, setChoice] = useState<MePatch>({});
  const theme = choice.theme ?? user.theme;
  const emailOn = choice.email_notifications ?? user.email_notifications;

  async function saveName(e: React.FormEvent) {
    e.preventDefault();
    setSaved(false);
    setNameError(null);
    const next = name.trim();
    if (next === "") return setNameError("Nama wajib diisi");
    if (next === user.name) return;
    try {
      await update.mutateAsync({ name: next });
      setName(next);
      setSaved(true);
    } catch (err) {
      setNameError(msg(err)); // keep what was typed so it can be fixed
    }
  }

  async function pref(patch: MePatch) {
    setPrefError(null);
    setChoice((c) => ({ ...c, ...patch })); // synchronously, so the control never flickers back
    try {
      await update.mutateAsync(patch);
    } catch (err) {
      setPrefError(msg(err));
    } finally {
      // The cache now holds the saved value, or the rolled-back one.
      setChoice((c) => {
        const next = { ...c };
        for (const k of Object.keys(patch) as Array<keyof MePatch>) delete next[k];
        return next;
      });
    }
  }

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-8">
      <h1 className="text-2xl font-bold">Pengaturan</h1>

      <section aria-labelledby="profil" className="flex flex-col gap-3">
        <h2 id="profil" className="text-lg font-semibold">
          Profil
        </h2>
        <form onSubmit={saveName} className="flex flex-col gap-3" noValidate>
          <Input
            label="Nama"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setSaved(false);
            }}
            error={nameError}
            maxLength={100}
            autoComplete="name"
          />
          <div className="flex items-center gap-3">
            <Button type="submit" loading={update.isPending && update.variables?.name !== undefined}>
              Simpan nama
            </Button>
            {saved && (
              <p role="status" className="text-sm font-semibold text-success">
                Tersimpan
              </p>
            )}
          </div>
        </form>
      </section>

      <section aria-labelledby="tampilan" className="flex flex-col gap-3">
        <h2 id="tampilan" className="text-lg font-semibold">
          Tampilan
        </h2>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 text-sm font-semibold">Tema</legend>
          <div className="flex flex-wrap gap-2">
            {THEMES.map((t) => (
              <label
                key={t.value}
                className={cn(
                  "inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-control border px-3 text-base md:min-h-10",
                  theme === t.value ? "border-accent-text bg-accent/15 font-semibold text-accent-text" : "border-border-strong hover:bg-bg",
                )}
              >
                <input
                  type="radio"
                  name="theme"
                  value={t.value}
                  checked={theme === t.value}
                  onChange={() => void pref({ theme: t.value })}
                  className="accent-[var(--color-accent-text)]"
                />
                {t.label}
              </label>
            ))}
          </div>
        </fieldset>
      </section>

      <section aria-labelledby="notif" className="flex flex-col gap-3">
        <h2 id="notif" className="text-lg font-semibold">
          Notifikasi
        </h2>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 text-base">
          <input
            type="checkbox"
            role="switch"
            checked={emailOn}
            onChange={(e) => void pref({ email_notifications: e.target.checked })}
            className="size-5 accent-[var(--color-accent-text)]"
          />
          Kirim notifikasi ke email
        </label>
        <FormError message={prefError} />
      </section>
    </div>
  );
}
