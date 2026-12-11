"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQueryClient } from "@tanstack/react-query";
import { Download, File as FileIcon, FileImage, FileText, MoreHorizontal, Paperclip, Plus, Trash2, Upload as UploadIcon, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { formatJakarta, relativeTime } from "@/lib/activity";
import {
  attachmentUrl,
  cancelUpload,
  deleteAttachment,
  dismissUpload,
  formatSize,
  LOAD_FAILED,
  MAX_PER_ITEM,
  retryUpload,
  startUploads,
  thumbUrl,
  useAttachments,
  useUploads,
  useUploadsDisabled,
  type Upload,
} from "@/lib/attachments";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Attachment, Item, Member } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow } from "@/lib/useNow";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { AttachmentLightbox } from "./AttachmentLightbox";
import { EMPTY_ROW_CLASS, PanelSection } from "./PanelSection";
import type { AttachNoticeState } from "./usePasteToAttach";

export interface AttachmentsSectionProps {
  item: Item;
  members: Member[];
  /** The project's store: the list follows its attachment.* events. */
  sync: ProjectSync;
  open: boolean;
  onToggle: () => void;
  /** Unfolds the section: new uploads show their progress even where it was folded (phones). */
  onReveal: () => void;
  /** Uploading and deleting are offered (lib/readOnly itemReadOnly is false). */
  writable: boolean;
  /** A resync is running: no deletes for now. */
  disabled: boolean;
  /** Files are being dragged over the panel (usePasteToAttach). */
  dragging: boolean;
}

const ADD_BUTTON_CLASS =
  "-mx-2 inline-flex min-h-11 items-center gap-2 rounded-control px-2 text-sm font-semibold text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text";

/** The ⋯ of an image tile: over the thumbnail's corner, so the name below gets the tile's full width. */
// Over the thumbnail: an opaque surface on hover/open so it reads against any image; the global focus ring sits
// outside it (outline-offset), over a surface-coloured ring, so it stays visible on any thumbnail.
const TILE_MENU_CLASS =
  "absolute right-1 top-1 size-11 rounded-full bg-surface/90 text-text shadow-card hover:bg-surface hover:text-accent-text focus-visible:bg-surface focus-visible:text-accent-text focus-visible:ring-2 focus-visible:ring-surface data-[state=open]:bg-surface md:size-8";

const MENU_ITEM = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold outline-none md:min-h-9";

/**
 * "Lampiran · 4" (spec §5.6): images (with a preview) as a thumbnail grid,
 * 3 columns on phones and 4 on desktop, other files as rows (icon, name,
 * size, uploader, time); each has ⋯ Unduh / Hapus. Uploads in flight show as
 * progress rows with Batal, failures inline with Coba lagi. Empty: only the
 * drop area (phones: "Tambah lampiran"). An archived task or project offers
 * Unduh only. Hidden when the server has attachments turned off.
 */
export function AttachmentsSection({ item, members, sync, open, onToggle, onReveal, writable, disabled, dragging }: AttachmentsSectionProps) {
  const qc = useQueryClient();
  const off = useUploadsDisabled();
  const q = useAttachments(item.id, sync);
  const uploads = useUploads(item.id);
  const [viewing, setViewing] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ a: Attachment; busy: boolean; error: string | null } | null>(null);

  const list = q.data;
  const images = useMemo(() => (list ?? []).filter((a) => a.has_preview), [list]);
  const files = useMemo(() => (list ?? []).filter((a) => !a.has_preview), [list]);
  const memberName = useMemo(() => new Map(members.map((m) => [m.id, m.name])), [members]);
  // A new upload (picked, pasted or dropped) unfolds the section, so its progress is in view.
  const uploading = uploads.filter((u) => u.state === "uploading").length;
  const seenUploading = useRef(uploading);
  useEffect(() => {
    if (uploading > seenUploading.current && !open) onReveal();
    seenUploading.current = uploading;
  }, [uploading, open, onReveal]);

  if (off) return null;

  const count = list ? list.length : (item.attachment_count ?? 0);
  const failed = !list && q.isError;
  const add = (fs: File[]) => startUploads(qc, item.id, fs);

  if (count === 0 && uploads.length === 0 && !failed) {
    if (!writable) return null;
    return <PanelSection title="Lampiran" open={false} onToggle={onToggle} emptyContent={<AddArea onFiles={add} dragging={dragging} empty />} />;
  }

  const remove = async () => {
    if (!confirm || confirm.busy) return;
    setConfirm({ ...confirm, busy: true, error: null });
    const res = await deleteAttachment(qc, confirm.a);
    if (res.ok) setConfirm(null);
    else setConfirm((c) => c && { ...c, busy: false, error: res.message });
  };
  const menu = (a: Attachment, className?: string) => (
    <AttachmentMenu a={a} writable={writable} disabled={disabled} onDelete={() => setConfirm({ a, busy: false, error: null })} className={className} />
  );

  return (
    <PanelSection title="Lampiran" count={count || null} open={open} onToggle={onToggle}>
      {uploads.length > 0 && (
        <ul aria-label="Unggahan" className="flex flex-col gap-2">
          {uploads.map((u) => (
            <UploadRow key={u.id} u={u} onCancel={() => cancelUpload(u.id)} onRetry={() => retryUpload(qc, u.id)} onDismiss={() => dismissUpload(u.id)} />
          ))}
        </ul>
      )}

      {!list && q.isPending && <Skeleton count={item.attachment_count ?? 1} />}
      {failed && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control bg-danger-bg px-3 py-2 text-sm text-danger">
          <span className="min-w-0 flex-1 font-semibold">{LOAD_FAILED}</span>
          <Button variant="secondary" onClick={() => void q.refetch()}>
            Coba lagi
          </Button>
        </div>
      )}

      {images.length > 0 && (
        <ul aria-label="Gambar" className="grid grid-cols-3 gap-2 md:grid-cols-4">
          {images.map((a) => (
            <li key={a.id} data-attachment-tile={a.id} className="relative flex min-w-0 flex-col gap-1">
              <Thumb a={a} onOpen={() => setViewing(a.id)} />
              <span title={a.file_name} className="block truncate text-xs text-muted">
                {a.file_name}
              </span>
              {menu(a, TILE_MENU_CLASS)}
            </li>
          ))}
        </ul>
      )}

      {files.length > 0 && (
        <ul aria-label="File" className="flex flex-col divide-y divide-border rounded-control border border-border">
          {files.map((a) => (
            <FileRow key={a.id} a={a} uploader={memberName.get(a.uploader_user_id) ?? "Anggota"} menu={menu(a)} />
          ))}
        </ul>
      )}

      {writable &&
        (count >= MAX_PER_ITEM ? (
          <p data-attach-full className="text-sm text-muted">
            Sudah 50 lampiran, batas per task. Hapus salah satu untuk menambah.
          </p>
        ) : (
          <AddArea onFiles={add} dragging={dragging} />
        ))}

      {viewing && (
        <AttachmentLightbox
          images={images}
          current={viewing}
          onChange={setViewing}
          onClose={() => setViewing(null)}
        />
      )}
      <Dialog
        open={confirm !== null}
        onOpenChange={(o) => !o && !confirm?.busy && setConfirm(null)}
        title={confirm ? `Hapus lampiran "${confirm.a.file_name}"?` : "Hapus lampiran?"}
        description="Lampiran yang dihapus tidak bisa dikembalikan."
      >
        {confirm?.error && (
          <p role="alert" className="mt-3 rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
            {confirm.error}
          </p>
        )}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={confirm?.busy} onClick={() => setConfirm(null)}>
            Batal
          </Button>
          <Button variant="danger" loading={confirm?.busy} onClick={() => void remove()}>
            Hapus
          </Button>
        </div>
      </Dialog>
    </PanelSection>
  );
}

/**
 * Desktop: the drop area "Seret file ke sini atau pilih file · maks. 20 MB per
 * file." (lit while files are dragged over the panel). Phones: a 44 px
 * "Tambah lampiran" button; the file picker allows the camera (no `accept`,
 * no `capture`).
 */
function AddArea({ onFiles, dragging, empty = false }: { onFiles: (files: File[]) => void; dragging: boolean; empty?: boolean }) {
  const phone = useMediaQuery("(max-width: 767px)");
  const input = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const pick = () => input.current?.click();
  const fileInput = (
    <input
      ref={input}
      type="file"
      multiple
      tabIndex={-1}
      aria-hidden
      className="sr-only"
      onChange={(e) => {
        const fs = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = ""; // the same file again is a new pick
        if (fs.length > 0) onFiles(fs);
      }}
    />
  );

  if (phone) {
    return (
      <div>
        <button type="button" onClick={pick} className={empty ? EMPTY_ROW_CLASS : ADD_BUTTON_CLASS}>
          <Plus aria-hidden className="size-4" />
          Tambah lampiran
        </button>
        {fileInput}
      </div>
    );
  }
  return (
    <div
      data-attach-drop
      data-dragging={dragging || undefined}
      className={cn(
        "flex items-center gap-3 rounded-control border border-dashed px-3 py-3 text-sm text-muted transition-colors duration-150 ease-out",
        dragging ? "border-accent bg-accent/10 text-text" : "border-border-strong",
        empty && "mt-1",
      )}
    >
      <UploadIcon aria-hidden className={cn("size-4 shrink-0", dragging ? "text-accent-text" : "text-muted")} />
      <p id={hintId} className="min-w-0 flex-1">
        Seret file ke sini atau{" "}
        <button type="button" onClick={pick} className="font-semibold text-accent-text underline-offset-2 hover:underline focus-visible:underline">
          pilih file
        </button>{" "}
        · maks. 20 MB per file.
      </p>
      {fileInput}
    </div>
  );
}

/** A thumbnail button; a thumbnail that fails to load becomes a neutral file tile (never an empty box). */
function Thumb({ a, onOpen }: { a: Attachment; onOpen: () => void }) {
  const [broken, setBroken] = useState(false);
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={broken ? a.file_name : undefined}
      className="flex aspect-square w-full items-center justify-center overflow-hidden rounded-control border border-border bg-bg transition-[filter] duration-150 ease-out hover:brightness-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      {broken ? (
        <FileImage aria-hidden data-thumb-broken className="size-8 text-muted" />
      ) : (
        <>
          {/* Only ever the api's own JPEG thumbnail (web-notes T29); next/image would refetch it without the session. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={thumbUrl(a.id)} alt={a.file_name} loading="lazy" decoding="async" draggable={false} onError={() => setBroken(true)} className="size-full object-cover" />
        </>
      )}
    </button>
  );
}

function UploadRow({ u, onCancel, onRetry, onDismiss }: { u: Upload; onCancel: () => void; onRetry: () => void; onDismiss: () => void }) {
  if (u.state === "failed") {
    return (
      <li data-upload-failed role="alert" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-control bg-danger-bg py-1 pl-3 pr-1 text-sm">
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold text-text" title={u.file.name}>
            <bdi>{u.file.name}</bdi>
          </span>
          <span className="block font-semibold text-danger">{u.error}</span>
        </span>
        {u.retryable && (
          <Button variant="secondary" onClick={onRetry}>
            Coba lagi
          </Button>
        )}
        <button
          type="button"
          aria-label="Tutup"
          onClick={onDismiss}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-surface hover:text-text md:size-9"
        >
          <X aria-hidden className="size-4" />
        </button>
      </li>
    );
  }
  const text = ` · Mengunggah… ${u.pct}%`;
  return (
    <li className="flex items-center gap-2 rounded-control border border-border py-1 pl-3 pr-1">
      <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={u.pct} aria-valuetext={`${u.file.name}${text}`} className="flex min-w-0 flex-1 flex-col gap-1.5 py-1">
        <span className="flex min-w-0 text-sm">
          <span className="truncate font-semibold">
            <bdi>{u.file.name}</bdi>
          </span>
          <span className="shrink-0 whitespace-pre text-muted tabular-nums">{text}</span>
        </span>
        <span aria-hidden className="block h-1 overflow-hidden rounded-full bg-border">
          <span className="block h-full rounded-full bg-accent transition-[width] duration-150 ease-out motion-reduce:transition-none" style={{ width: `${u.pct}%` }} />
        </span>
      </div>
      {/* At 100% the body is sent: the api may already have recorded it, so Batal would not undo anything. */}
      {u.pct < 100 && (
        <Button variant="ghost" onClick={onCancel}>
          Batal
        </Button>
      )}
    </li>
  );
}

function FileKindIcon({ a }: { a: Attachment }) {
  const cls = "size-5 shrink-0 text-muted";
  if (a.content_type.startsWith("image/")) return <FileImage aria-hidden className={cls} />;
  if (a.content_type === "application/pdf" || a.content_type.startsWith("text/")) return <FileText aria-hidden className={cls} />;
  return <FileIcon aria-hidden className={cls} />;
}

function FileRow({ a, uploader, menu }: { a: Attachment; uploader: string; menu: ReactNode }) {
  const now = useNow(30_000);
  return (
    <li data-attachment-row={a.id} className="flex min-h-11 items-center gap-3 py-1.5 pl-3 pr-1">
      <FileKindIcon a={a} />
      <div className="min-w-0 flex-1">
        <a href={attachmentUrl(a.id)} download={a.file_name} title={a.file_name} className="block truncate text-sm font-semibold text-text hover:underline">
          {a.file_name}
        </a>
        <p className="truncate text-xs text-muted">
          <span className="tabular-nums">{formatSize(a.size_bytes)}</span> · {uploader} ·{" "}
          <time dateTime={a.created_at} title={formatJakarta(a.created_at)}>
            {relativeTime(a.created_at, now)}
          </time>
        </p>
      </div>
      {menu}
    </li>
  );
}

function AttachmentMenu({ a, writable, disabled, onDelete, className }: { a: Attachment; writable: boolean; disabled: boolean; onDelete: () => void; className?: string }) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        aria-label={`Aksi untuk ${a.file_name}`}
        className={cn(
          "inline-flex shrink-0 items-center justify-center transition-colors duration-150 ease-out",
          className ?? "size-11 rounded-control text-muted hover:bg-bg hover:text-text md:size-8",
        )}
      >
        <MoreHorizontal aria-hidden className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-44 rounded-card border border-border bg-surface p-1 shadow-card">
          <Menu.Item asChild className={`${MENU_ITEM} text-text data-[highlighted]:bg-bg`}>
            <a href={attachmentUrl(a.id)} download={a.file_name}>
              <Download aria-hidden className="size-4 text-muted" />
              Unduh
            </a>
          </Menu.Item>
          {writable && (
            <Menu.Item disabled={disabled} onSelect={onDelete} className={`${MENU_ITEM} text-danger data-[disabled]:opacity-50 data-[highlighted]:bg-danger-bg`}>
              <Trash2 aria-hidden className="size-4" />
              Hapus
            </Menu.Item>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function Skeleton({ count }: { count: number }) {
  const n = Math.min(Math.max(count, 1), 4);
  return (
    <div aria-busy className="flex flex-col gap-2">
      <span className="sr-only" role="status">
        Memuat lampiran…
      </span>
      <div className="grid grid-cols-3 gap-2 md:grid-cols-4">
        {Array.from({ length: n }, (_, i) => (
          <span key={i} data-attachment-skeleton className="aspect-square animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none" />
        ))}
      </div>
    </div>
  );
}

const NOTICE_MS = 8000;

/**
 * The paste announcement (usePasteToAttach): a live region that is always
 * mounted, shown as a bar at the bottom of the panel with "Lihat lampiran"
 * and a close button. It goes after 8 s unless the pointer or focus is on it.
 */
export function AttachNotice({ notice, onView, onDismiss }: { notice: AttachNoticeState | null; onView: () => void; onDismiss: () => void }) {
  // Held for this notice only: once it goes (closed, or "Lihat lampiran" moved focus away), the next one starts its own 8 s.
  const [heldFor, setHeldFor] = useState<AttachNoticeState | null>(null);
  const held = notice !== null && heldFor === notice;
  const setHeld = (on: boolean) => setHeldFor(on ? notice : null);
  useEffect(() => {
    if (!notice || held) return;
    const t = setTimeout(onDismiss, NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice, held, onDismiss]);
  return (
    <div
      role="status"
      data-attach-notice
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className={cn(
        "pointer-events-none absolute inset-x-4 bottom-[calc(1rem+var(--sysbar-h,0px))] z-20 flex justify-center md:inset-x-6 md:bottom-6",
      )}
    >
      {notice && (
        <div
          className={cn(
            "pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-card border py-1 pl-3 pr-1 text-sm shadow-card",
            notice.failed ? "border-danger/40 bg-danger-bg text-danger" : "border-toast-border bg-toast text-white",
          )}
        >
          <Paperclip aria-hidden className="size-4 shrink-0" />
          <p className="min-w-0 flex-1 py-2 font-medium">{notice.text}</p>
          <button
            type="button"
            onClick={() => {
              onView();
              onDismiss();
            }}
            className={cn(
              "inline-flex min-h-11 shrink-0 items-center rounded-control px-2 font-semibold underline-offset-2 hover:underline md:min-h-8",
              notice.failed ? "text-danger" : "text-white",
            )}
          >
            Lihat lampiran
          </button>
          <button
            type="button"
            aria-label="Tutup pemberitahuan"
            onClick={onDismiss}
            className={cn(
              "inline-flex size-11 shrink-0 items-center justify-center rounded-control md:size-8",
              notice.failed ? "text-danger hover:bg-surface" : "text-white/80 hover:bg-white/10 hover:text-white",
            )}
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>
      )}
    </div>
  );
}
