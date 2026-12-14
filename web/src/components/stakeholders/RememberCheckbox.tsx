/** Admins only: keep a typed requester for next time. Off by default. */
export function RememberCheckbox({ checked, onChange, disabled }: { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 text-base text-text md:min-h-9">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="size-5 accent-[var(--color-accent-text)]" />
      Simpan ke daftar stakeholder
    </label>
  );
}
