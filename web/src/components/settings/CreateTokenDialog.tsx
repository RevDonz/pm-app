"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isLostAnswer } from "@/lib/api";
import { createToken, curlExample, EXPIRY_OPTIONS, MAX_TOKEN_NAME, tokenErrorText, tokensKey, validateTokenDraft, type TokenDraft, type TokenErrors, type TokenField } from "@/lib/apiTokens";
import { projectsKey, useProjects } from "@/lib/queries";
import { useUser } from "@/lib/user-context";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { RevealSecret } from "@/components/ui/RevealSecret";
import { Skeleton } from "@/components/ui/Skeleton";
import { cn } from "@/components/ui/cn";

/** The fields in reading order: the first one with an error takes the focus. */
const FIELDS: TokenField[] = ["name", "scope", "projects", "expiry", "password"];

/**
 * Buat token (spec §5.8.5): the form, then the new token once (RevealSecret). The password and the token are
 * component state only, so both are gone when the dialog closes.
 */
export function CreateTokenDialog({ onClose, onCloseAutoFocus }: { onClose: (created: boolean) => void; onCloseAutoFocus: (event: Event) => void }) {
  const me = useUser();
  const qc = useQueryClient();
  const sheet = useSheetProps();
  const projects = useProjects();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<TokenDraft>({ name: "", scope: "read", projectIds: null, days: 90, password: "" });
  const [errors, setErrors] = useState<TokenErrors>({});
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [secret, setSecret] = useState<string | null>(null);
  const revealed = useRef(false);

  function set(patch: Partial<TokenDraft>, field: TokenField) {
    setDraft((d) => ({ ...d, ...patch }));
    setErrors((e) => (e[field] || e.form ? { ...e, [field]: undefined, form: undefined } : e));
  }
  function show(next: TokenErrors) {
    setErrors(next);
    const first = FIELDS.find((f) => next[f]);
    // After the paint: a field disabled while sending takes no focus before it.
    if (first) requestAnimationFrame(() => form.current?.querySelector<HTMLElement>(`[data-field="${first}"] input, input[data-field="${first}"]`)?.focus());
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (sending.current) return;
    const local = validateTokenDraft(draft);
    if (Object.keys(local).length > 0) return show(local);
    sending.current = true;
    setBusy(true);
    setErrors({});
    try {
      const out = await createToken(draft);
      revealed.current = true;
      setDraft((d) => ({ ...d, password: "" }));
      setSecret(out.secret);
      void qc.invalidateQueries({ queryKey: tokensKey });
    } catch (err) {
      const next = tokenErrorText(err);
      show(next);
      // The list says whether it was made after all, how many there are, and which projects are left.
      if (isLostAnswer(err) || next.form) void qc.invalidateQueries({ queryKey: tokensKey });
      if (next.projects) void qc.invalidateQueries({ queryKey: projectsKey });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (secret !== null) {
    return (
      <RevealSecret
        secret={secret}
        title="Token dibuat"
        intro="Salin token ini sekarang. Token tidak akan ditampilkan lagi."
        copiedText="Token disalin."
        warning="Token ini tidak bisa ditampilkan lagi. Anda harus mencabutnya dan membuat token baru."
        onDone={() => onClose(true)}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <div className="flex flex-col gap-1">
          <p className="text-sm font-semibold">Contoh pemakaian</p>
          <pre tabIndex={0} role="region" aria-label="Contoh pemakaian" className="whitespace-pre-wrap break-all rounded-control bg-bg px-3 py-2 font-mono text-xs">
            {curlExample(window.location.origin)}
          </pre>
        </div>
      </RevealSecret>
    );
  }

  const picked = draft.projectIds;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && onClose(false)}
      // The form gives way to the token: focus belongs to the new dialog then, not to the button behind it.
      onCloseAutoFocus={(e) => (revealed.current ? e.preventDefault() : onCloseAutoFocus(e))}
      title="Buat token"
      {...sheet}
      className={sheet.variant === "sheet" ? sheet.className : "md:max-h-[calc(100dvh-4rem)] md:max-w-lg md:overflow-y-auto"}
    >
      <form ref={form} onSubmit={submit} noValidate className="mt-4 flex flex-col gap-4 max-md:mt-0 max-md:flex-1">
        <Input
          label="Nama"
          data-field="name"
          placeholder="mis. Laporan mingguan"
          value={draft.name}
          onChange={(e) => set({ name: e.target.value }, "name")}
          error={errors.name}
          maxLength={MAX_TOKEN_NAME * 2}
          autoComplete="off"
        />
        <Choice legend="Akses" field="scope" error={errors.scope}>
          <Radio name="scope" checked={draft.scope === "read"} onChange={() => set({ scope: "read" }, "scope")}>
            Baca saja
          </Radio>
          <Radio name="scope" checked={draft.scope === "write"} onChange={() => set({ scope: "write" }, "scope")}>
            Baca dan tulis
          </Radio>
        </Choice>
        <Choice legend="Proyek" field="projects" error={errors.projects}>
          <Radio name="projects" checked={picked === null} onChange={() => set({ projectIds: null }, "projects")}>
            Semua proyek yang bisa saya lihat
          </Radio>
          <Radio name="projects" checked={picked !== null} onChange={() => set({ projectIds: [] }, "projects")}>
            Pilih proyek…
          </Radio>
          {picked !== null && (
            <div className="ml-7">
              {projects.isPending && (
                <div role="status" aria-label="Memuat proyek" className="flex flex-col gap-2 py-1">
                  <Skeleton className="h-5 w-40 rounded-control" />
                  <Skeleton className="h-5 w-32 rounded-control" />
                </div>
              )}
              {projects.isError && !projects.data && (
                <p role="alert" className="text-sm text-danger">
                  Proyek tidak bisa dimuat.{" "}
                  <button type="button" onClick={() => void projects.refetch()} className="inline-flex min-h-11 items-center font-semibold underline md:min-h-9">
                    Coba lagi
                  </button>
                </p>
              )}
              {projects.data?.length === 0 && <p className="text-sm text-muted">Belum ada proyek.</p>}
              {projects.data && projects.data.length > 0 && (
                <ul aria-label="Proyek untuk token ini" className="max-h-52 overflow-y-auto rounded-control border border-border px-3 py-1">
                  {projects.data.map((p) => (
                    <li key={p.id}>
                      <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9">
                        <input
                          type="checkbox"
                          checked={picked.includes(p.id)}
                          onChange={(e) => set({ projectIds: e.target.checked ? [...picked, p.id] : picked.filter((id) => id !== p.id) }, "projects")}
                          className="size-4 shrink-0 accent-[var(--color-accent-text)]"
                        />
                        <span className="min-w-0 truncate">
                          <span className="font-semibold">{p.key}</span> <span className="text-muted">{p.name}</span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Choice>
        <Choice legend="Kedaluwarsa" field="expiry" error={errors.expiry} row>
          {EXPIRY_OPTIONS.map((o) => (
            <Radio key={o.days} name="expiry" checked={draft.days === o.days} onChange={() => set({ days: o.days }, "expiry")}>
              {o.label}
            </Radio>
          ))}
        </Choice>
        {/* For password managers: whose password this is. Without it they take the token's name for the account. */}
        <input type="email" name="username" autoComplete="username" value={me.email} readOnly hidden />
        <Input
          label="Password Anda"
          data-field="password"
          type="password"
          autoComplete="current-password"
          hint="Untuk keamanan, masukkan password Anda."
          value={draft.password}
          onChange={(e) => set({ password: e.target.value }, "password")}
          error={errors.password}
        />
        <FormError message={errors.form ?? null} />
        <div className="flex justify-end gap-2 max-md:mt-auto max-md:*:flex-1">
          <Button variant="secondary" onClick={() => onClose(false)} disabled={busy}>
            Batal
          </Button>
          <Button type="submit" loading={busy}>
            Buat token
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** A group of radios with its own error text. */
function Choice({ legend, field, error, row = false, children }: { legend: string; field: TokenField; error?: string; row?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <fieldset data-field={field} aria-describedby={error ? id : undefined} className="min-w-0">
      <legend className="mb-1 text-sm font-semibold">{legend}</legend>
      <div className={row ? "flex flex-wrap gap-x-5" : "flex flex-col"}>{children}</div>
      {error && (
        <p id={id} role="alert" className="mt-1 text-xs font-semibold text-danger">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function Radio({ name, checked, onChange, children }: { name: string; checked: boolean; onChange: () => void; children: ReactNode }) {
  return (
    <label className={cn("flex min-h-11 cursor-pointer items-center gap-2 md:min-h-9", checked && "font-semibold")}>
      <input type="radio" name={name} checked={checked} onChange={onChange} className="size-4 shrink-0 accent-[var(--color-accent-text)]" />
      {children}
    </label>
  );
}
