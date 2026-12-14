"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { ApiError } from "@/lib/api";
import { createSaveQueue, DEFAULT_EMAIL_KINDS, EMAIL_KINDS, toggleKind, type EmailKind } from "@/lib/emailPrefs";
import type { ThemePref } from "@/lib/types";
import { useUpdateMe, type MePatch } from "@/lib/useUpdateMe";
import { useUser } from "@/lib/user-context";
import { ApiTokens } from "@/components/settings/ApiTokens";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { useShortcutsHelp } from "@/components/shortcuts/ShortcutsProvider";
import { useSingleKeyShortcuts } from "@/lib/shortcuts";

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

  // Email kinds: saved through a queue (one request at a time, newest set wins).
  const [draft, setDraft] = useState<EmailKind[]>(user.email_notify_kinds);
  const [kindsError, setKindsError] = useState<string | null>(null);
  const [queue] = useState(() =>
    createSaveQueue(async (kinds) => (await update.mutateAsync({ email_notify_kinds: kinds })).user.email_notify_kinds, user.email_notify_kinds),
  );
  const saving = useSyncExternalStore(queue.subscribe, queue.saving, () => false);
  const kinds = saving ? draft : user.email_notify_kinds;
  useEffect(() => {
    // When a save settles, show the saved set; after a failure that is the last confirmed one.
    return queue.subscribe(() => {
      if (queue.saving()) return;
      setDraft(queue.confirmed());
      setKindsError(queue.failed() ? "Pengaturan email belum tersimpan. Coba lagi." : null);
    });
  }, [queue]);
  function setKinds(next: EmailKind[]) {
    setKindsError(null);
    setDraft(next);
    queue.push(next);
  }
  const noneOn = kinds.length === 0;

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
    // Wide for the token table; the other sections keep a readable line.
    <div className="mx-auto flex max-w-5xl flex-col gap-8 [&>:not(#token-api)]:max-w-xl">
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
                  theme === t.value ? "border-accent-text bg-accent/10 font-semibold text-accent-text" : "border-border-strong hover:bg-bg",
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
        {/* Only theme saves report here now: email preferences have their own queue and error below. */}
        <FormError message={prefError} />
      </section>

      <section aria-labelledby="notif" className="flex flex-col gap-3">
        <h2 id="notif" className="text-lg font-semibold">
          Notifikasi
        </h2>
        <fieldset className="flex flex-col gap-1" aria-describedby="email-help">
          <legend className="mb-1 text-sm font-semibold">Kirim email ke Anda saat:</legend>
          {EMAIL_KINDS.map((k) => (
            <label key={k.kind} className="flex min-h-11 cursor-pointer items-center gap-3 text-base">
              <input
                type="checkbox"
                role="switch"
                checked={kinds.includes(k.kind)}
                onChange={(e) => setKinds(toggleKind(kinds, k.kind, e.target.checked))}
                className="size-5 accent-[var(--color-accent-text)]"
              />
              {k.label}
            </label>
          ))}
        </fieldset>
        <p id="email-help" className="text-sm text-muted">
          Notifikasi di dalam aplikasi tetap selalu muncul.
        </p>
        <div className="flex items-center gap-3">
          <Button type="button" variant="secondary" onClick={() => setKinds(noneOn ? DEFAULT_EMAIL_KINDS : [])}>
            {noneOn ? "Kembalikan ke bawaan" : "Matikan semua email"}
          </Button>
          <p role="status" className="text-sm text-muted">
            {saving ? "Menyimpan…" : ""}
          </p>
        </div>
        <FormError message={kindsError} />
      </section>

      <ShortcutsSetting />

      <ApiTokens />
    </div>
  );
}

/** Task 37: "Pintasan satu tombol" (per device; WCAG 2.1.4). The "?" overlay links here (#pintasan). */
function ShortcutsSetting() {
  const [on, setOn] = useSingleKeyShortcuts();
  const help = useShortcutsHelp();
  return (
    <section id="pintasan" aria-labelledby="pintasan-judul" className="flex scroll-mt-6 flex-col gap-3">
      <h2 id="pintasan-judul" className="text-lg font-semibold">
        Pintasan keyboard
      </h2>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-base">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(e) => setOn(e.target.checked)}
          aria-describedby="pintasan-help"
          className="size-5 accent-[var(--color-accent-text)]"
        />
        Pintasan satu tombol
      </label>
      <p id="pintasan-help" className="text-sm text-muted">
        Tombol seperti N, / (garis miring) dan G lalu B langsung menjalankan perintah. Matikan bila Anda memakai pembaca layar atau sering salah tekan.
        Ctrl K (⌘ K di Mac) dan Esc tetap aktif. Berlaku di perangkat ini saja.
      </p>
      {help && (
        <div>
          <Button type="button" variant="secondary" onClick={help.openHelp}>
            Lihat semua pintasan
          </Button>
        </div>
      )}
    </section>
  );
}
