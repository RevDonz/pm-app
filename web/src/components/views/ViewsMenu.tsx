"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Bookmark, Check, ChevronDown, MoreHorizontal, Plus, User, Users } from "lucide-react";
import { useState } from "react";
import type { SavedView } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { toastQueue } from "@/lib/toasts";
import { SaveViewDialog, type SaveViewMode } from "./SaveViewDialog";
import { viewErrorText, type SavedViews } from "./useSavedViews";
import { ViewChangedChip } from "./ViewChangedChip";

const row =
  "relative flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-control py-1.5 pl-8 pr-2 text-sm text-text outline-none data-[disabled]:cursor-default data-[disabled]:opacity-50 data-[highlighted]:bg-bg md:min-h-9";

/** After a direct "Bagikan ke tim": the copy is made, the personal view stays. */
export const SHARED_COPY_TOAST = "Salinan bersama dibuat. Tampilan pribadi Anda tetap ada.";
let localToast = 0;
const groupLabel = "flex items-center gap-1.5 px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-muted";

/** The dialog in front: save (create / rename / share copy) or delete, with its view. */
type Open = { kind: SaveViewMode; view?: SavedView; error?: string | null } | { kind: "delete"; view: SavedView } | null;

export interface ViewsMenuProps {
  views: SavedViews;
  /** "toolbar": the left end of the desktop toolbar. "sheet": the phone sheet's first row, "Tampilan: Semua task ▾". */
  variant?: "toolbar" | "sheet";
  /** false: only picks a view (Analitik). Nothing here saves, renames, shares or deletes one. */
  canSave?: boolean;
}

/**
 * Tampilan (spec §5.9): "Semua task", the shared views (Users icon), the
 * user's own (User icon) and "Simpan tampilan…"; each view has a ⋯ menu
 * (Ganti nama · Bagikan ke tim (buat salinan), personal only · Hapus). Next to
 * it, "Diubah" when the URL no longer matches the view in use. The notice of
 * a view in use deleted elsewhere is the page's (under the toolbar).
 */
export function ViewsMenu({ views, variant = "toolbar", canSave = true }: ViewsMenuProps) {
  const [open, setOpen] = useState<Open>(null);
  const sheet = variant === "sheet";
  const name = views.active?.name ?? "Semua task";
  // A dialog opened from a menu item waits for the menu to close (its focus return would fight the dialog's).
  const later = (o: Open) => setTimeout(() => setOpen(o), 0);
  // What would be saved: the URL for a new view, the view itself for its shared copy.
  const draft = open?.kind === "create" ? views.draft() : open?.kind === "share" && open.view ? views.draftOf(open.view) : null;

  const actions = (v: SavedView) => {
    const writable = v.scope === "personal" || views.canWriteShared;
    if (!writable) return null;
    return (
      <Menu.Sub>
        <Menu.SubTrigger
          aria-label={`Pilihan untuk ${v.name}`}
          className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-control text-muted outline-none data-[highlighted]:bg-bg data-[state=open]:bg-bg md:size-9"
        >
          <MoreHorizontal aria-hidden className="size-4" />
        </Menu.SubTrigger>
        <Menu.Portal>
          <Menu.SubContent sideOffset={4} className="z-[61] min-w-56 rounded-card border border-border bg-surface p-1 shadow-card">
            <Menu.Item className={cn(row, "pl-3")} onSelect={() => later({ kind: "rename", view: v })}>
              Ganti nama
            </Menu.Item>
            {v.scope === "personal" && (
              <Menu.Item
                className={cn(row, "pl-3")}
                disabled={!views.canWriteShared}
                onSelect={() => {
                  views.create(v.name, "shared", v).then(
                    // Not a remote change: an actor id of its own, so the queue neither skips nor merges it.
                    () => toastQueue.push({ actorId: `local:views:${++localToast}`, actorName: "", text: SHARED_COPY_TOAST }),
                    (err) => later({ kind: "share", view: v, error: viewErrorText(err) }),
                  );
                }}
              >
                Bagikan ke tim (buat salinan)
              </Menu.Item>
            )}
            <Menu.Item className={cn(row, "pl-3 text-danger")} onSelect={() => later({ kind: "delete", view: v })}>
              Hapus
            </Menu.Item>
          </Menu.SubContent>
        </Menu.Portal>
      </Menu.Sub>
    );
  };

  const viewRow = (v: SavedView) => (
    <div key={v.id} className="flex items-center">
      <Menu.Item className={row} onSelect={() => views.pick(v)} aria-current={views.active?.id === v.id || undefined}>
        {views.active?.id === v.id && <Check aria-hidden className="absolute left-2 size-4" />}
        <span className="min-w-0 truncate" title={v.name}>
          {v.name}
        </span>
      </Menu.Item>
      {canSave && actions(v)}
    </div>
  );

  const empty = views.shared.length === 0 && views.personal.length === 0 && !views.personalLoading && !views.personalError;

  return (
    <div className={cn("flex items-center gap-2", sheet ? "flex-col items-stretch" : "flex-wrap")}>
      <div className="flex min-w-0 items-center gap-2">
        <Menu.Root>
          <Menu.Trigger
            aria-label={`Tampilan: ${name}`}
            className={cn(
              "inline-flex min-w-0 items-center gap-1.5 rounded-control border border-border-strong bg-surface px-3 font-semibold text-text hover:bg-bg data-[state=open]:border-accent",
              sheet ? "min-h-11 flex-1 text-base" : "min-h-9 max-w-56 text-sm",
            )}
          >
            <Bookmark aria-hidden className="size-4 shrink-0 text-muted" />
            <span className="min-w-0 truncate" title={name}>
              {sheet ? `Tampilan: ${name}` : name}
            </span>
            <ChevronDown aria-hidden className={cn("size-4 shrink-0 text-muted", sheet && "ml-auto")} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              align="start"
              sideOffset={4}
              aria-label="Tampilan"
              aria-labelledby={undefined}
              className={cn(
                "z-[60] max-h-[min(70vh,32rem)] overflow-y-auto rounded-card border border-border bg-surface p-1 shadow-card",
                sheet ? "w-[var(--radix-dropdown-menu-trigger-width)]" : "w-72",
              )}
            >
              <Menu.Item className={row} onSelect={() => views.pick(null)} aria-current={!views.active || undefined}>
                {!views.active && <Check aria-hidden className="absolute left-2 size-4" />}
                Semua task
              </Menu.Item>
              {views.shared.length > 0 && (
                <Menu.Group aria-label="Tampilan bersama">
                  <Menu.Separator className="my-1 h-px bg-border" />
                  <Menu.Label className={groupLabel}>
                    <Users aria-hidden className="size-3.5" />
                    Tampilan bersama
                  </Menu.Label>
                  {views.shared.map(viewRow)}
                </Menu.Group>
              )}
              {(views.personal.length > 0 || views.personalLoading || views.personalError) && (
                <Menu.Group aria-label="Tampilan saya">
                  <Menu.Separator className="my-1 h-px bg-border" />
                  <Menu.Label className={groupLabel}>
                    <User aria-hidden className="size-3.5" />
                    Tampilan saya
                  </Menu.Label>
                  {views.personal.map(viewRow)}
                  {views.personalLoading && <p className="px-3 py-2 text-sm text-muted">Memuat…</p>}
                  {views.personalError && (
                    <>
                      <p className="px-3 py-2 text-sm text-danger">Tampilan saya tidak bisa dimuat.</p>
                      <Menu.Item
                        className={cn(row, "pl-3 font-semibold")}
                        onSelect={(e) => {
                          // Stay open: "Memuat…", then the views or the error again.
                          e.preventDefault();
                          views.retryPersonal();
                        }}
                      >
                        Coba lagi
                      </Menu.Item>
                    </>
                  )}
                </Menu.Group>
              )}
              {empty && <p className="px-3 py-2 text-sm text-muted">Belum ada tampilan tersimpan.</p>}
              {canSave && (
                <>
                  <Menu.Separator className="my-1 h-px bg-border" />
                  <Menu.Item className={cn(row, "font-semibold")} onSelect={() => later({ kind: "create" })}>
                    <Plus aria-hidden className="absolute left-2 size-4" />
                    Simpan tampilan…
                  </Menu.Item>
                </>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        {/* Picked again in the menu, the view is back as saved. */}
        {!canSave && views.active && views.modified && <span className="shrink-0 text-xs text-muted">diubah</span>}
        {canSave && views.active && views.modified && (
          <ViewChangedChip
            view={views.active}
            canWriteShared={views.canWriteShared}
            onSaveChanges={views.saveChanges}
            onSaveAs={() => setOpen({ kind: "create" })}
            onRevert={views.revert}
            large={sheet}
          />
        )}
      </div>

      <SaveViewDialog
        open={open !== null && open.kind !== "delete"}
        onOpenChange={(o) => !o && setOpen(null)}
        mode={open && open.kind !== "delete" ? open.kind : "create"}
        initialName={open && open.kind !== "create" && open.kind !== "delete" ? open.view?.name : ""}
        initialError={open && open.kind !== "delete" ? (open.error ?? null) : null}
        canShare={views.canWriteShared}
        sharedFull={views.sharedFull}
        personalFull={views.personalFull}
        dropped={draft?.dropped}
        tooBig={draft?.tooBig}
        onSubmit={async (n, shared) => {
          if (!open || open.kind === "delete") return;
          if (open.kind === "rename" && open.view) return views.rename(open.view, n);
          if (open.kind === "share" && open.view) return views.create(n, "shared", open.view);
          return views.create(n, shared ? "shared" : "personal");
        }}
      />
      <DeleteViewDialog view={open?.kind === "delete" ? open.view : null} onClose={() => setOpen(null)} onDelete={views.remove} />
    </div>
  );
}

function DeleteViewDialog({ view, onClose, onDelete }: { view: SavedView | null; onClose: () => void; onDelete: (v: SavedView) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open={view !== null}
      onOpenChange={(o) => {
        if (!o) {
          setError(null);
          onClose();
        }
      }}
      title={view ? `Hapus tampilan ${view.name}?` : "Hapus tampilan?"}
      description={view?.scope === "shared" ? "Tampilan ini hilang untuk semua anggota." : undefined}
    >
      <div className="mt-4 flex flex-col gap-4">
        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Batal
          </Button>
          <Button
            variant="danger"
            loading={busy}
            onClick={async () => {
              if (!view) return;
              setBusy(true);
              setError(null);
              try {
                await onDelete(view);
                onClose();
              } catch (err) {
                setError(viewErrorText(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Hapus
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
