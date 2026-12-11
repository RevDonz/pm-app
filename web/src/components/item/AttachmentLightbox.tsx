"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { attachmentUrl } from "@/lib/attachments";
import type { Attachment } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import { keepOpenForSystemBar } from "@/components/ui/Dialog";

export interface AttachmentLightboxProps {
  /** The task's images that have a preview (only those may be shown with <img>, web-notes T29). */
  images: Attachment[];
  /** The id on screen. */
  current: string;
  onChange: (id: string) => void;
  onClose: () => void;
}

const MAX_ZOOM = 4;
const SWIPE_PX = 50;
const DOUBLE_TAP_MS = 300;

const ctrl =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-full text-white transition-colors duration-150 ease-out hover:bg-white/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-30";

/**
 * The image viewer (spec §5.6): the original image (`alt` = file name), its
 * name, Unduh, and ←/→ (buttons and keys) between the task's images. Phones:
 * full screen, 44 px arrows, swipe left/right, pinch (and double tap) to
 * zoom, one finger pans a zoomed image. A Radix dialog of its own (not
 * ui/Dialog): it needs the whole viewport and a dark stage in both themes.
 */
export function AttachmentLightbox({ images, current, onChange, onClose }: AttachmentLightboxProps) {
  const index = images.findIndex((a) => a.id === current);
  const a = index >= 0 ? images[index] : undefined;
  // Deleted meanwhile (here or elsewhere): nothing left to show.
  useEffect(() => {
    if (!a) onClose();
  }, [a, onClose]);
  if (!a) return null;

  const prev = index > 0 ? images[index - 1] : undefined;
  const next = index < images.length - 1 ? images[index + 1] : undefined;
  const go = (to: Attachment | undefined) => to && onChange(to.id);

  return <Viewer a={a} index={index} count={images.length} prev={prev} next={next} go={go} onClose={onClose} />;
}

function Viewer({
  a,
  index,
  count,
  prev,
  next,
  go,
  onClose,
}: {
  a: Attachment;
  index: number;
  count: number;
  prev: Attachment | undefined;
  next: Attachment | undefined;
  go: (to: Attachment | undefined) => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // ←/→ on the document while open: the arrow button that had focus may just have become disabled (focus left it).
  const keys = useRef({ prev, next, go });
  useEffect(() => {
    keys.current = { prev, next, go };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const k = keys.current;
      if (e.key === "ArrowLeft" && k.prev) {
        e.preventDefault();
        k.go(k.prev);
      } else if (e.key === "ArrowRight" && k.next) {
        e.preventDefault();
        k.go(k.next);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <RadixDialog.Root open onOpenChange={(o) => !o && onClose()}>
      <RadixDialog.Portal>
        {/* Layered like the command palette: above the panel, under the system bar (which stays usable). */}
        <RadixDialog.Overlay className="fixed inset-0 z-[60] bg-black/80 max-md:bottom-[var(--sysbar-h,0px)]" />
        <RadixDialog.Content
          data-lightbox
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            closeRef.current?.focus();
          }}
          onPointerDownOutside={keepOpenForSystemBar}
          onInteractOutside={keepOpenForSystemBar}
          className="fixed inset-0 z-[61] flex flex-col bg-lightbox text-white outline-none max-md:bottom-[var(--sysbar-h,0px)] md:inset-8 md:rounded-card md:border md:border-white/10 md:shadow-card"
        >
          <div className="flex items-center gap-2 py-2 pl-4 pr-2">
            <div className="min-w-0 flex-1">
              <RadixDialog.Title className="truncate text-sm font-semibold" title={a.file_name}>
                {a.file_name}
              </RadixDialog.Title>
              <RadixDialog.Description className="text-xs text-white/70 tabular-nums">
                Gambar {index + 1} dari {count}
              </RadixDialog.Description>
            </div>
            <a
              href={attachmentUrl(a.id)}
              download={a.file_name}
              className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-control px-3 text-sm font-semibold text-white transition-colors duration-150 ease-out hover:bg-white/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white md:min-h-9"
            >
              <Download aria-hidden className="size-4" />
              Unduh
            </a>
            <RadixDialog.Close ref={closeRef} aria-label="Tutup" className={cn(ctrl, "md:size-9")}>
              <X aria-hidden className="size-5" />
            </RadixDialog.Close>
          </div>
          <Stage key={a.id} a={a} onSwipe={(dir) => go(dir < 0 ? next : prev)} />
          {count > 1 && (
            <>
              <button
                type="button"
                aria-label="Gambar sebelumnya"
                disabled={!prev}
                onClick={() => go(prev)}
                className={cn(ctrl, "absolute left-2 top-1/2 -translate-y-1/2 bg-black/50 md:left-4")}
              >
                <ChevronLeft aria-hidden className="size-6" />
              </button>
              <button
                type="button"
                aria-label="Gambar berikutnya"
                disabled={!next}
                onClick={() => go(next)}
                className={cn(ctrl, "absolute right-2 top-1/2 -translate-y-1/2 bg-black/50 md:right-4")}
              >
                <ChevronRight aria-hidden className="size-6" />
              </button>
            </>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

type View = { scale: number; x: number; y: number };
const FIT: View = { scale: 1, x: 0, y: 0 };

/** One image with its gestures; keyed by id, so a new image starts unzoomed. */
function Stage({ a, onSwipe }: { a: Attachment; onSwipe: (dir: -1 | 1) => void }) {
  const [view, setView] = useState<View>(FIT);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ startX: number; startY: number; pinchDist: number; pinchScale: number; multi: boolean; lastTap: number }>({
    startX: 0,
    startY: 0,
    pinchDist: 0,
    pinchScale: 1,
    multi: false,
    lastTap: 0,
  });

  const dist = () => {
    const [p, q] = [...pointers.current.values()];
    return Math.hypot(p.x - q.x, p.y - q.y);
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest("button, a")) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (pointers.current.size === 1) {
      g.startX = e.clientX;
      g.startY = e.clientY;
      g.multi = false;
    } else if (pointers.current.size === 2) {
      g.multi = true;
      g.pinchDist = dist();
      g.pinchScale = view.scale;
    }
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const last = pointers.current.get(e.pointerId);
    if (!last) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (pointers.current.size === 2 && g.pinchDist > 0) {
      const scale = Math.min(MAX_ZOOM, Math.max(1, (g.pinchScale * dist()) / g.pinchDist));
      setView((v) => ({ ...v, scale }));
    } else if (pointers.current.size === 1 && view.scale > 1) {
      setView((v) => ({ ...v, x: v.x + e.clientX - last.x, y: v.y + e.clientY - last.y }));
    }
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (pointers.current.size > 0) return;
    if (view.scale <= 1.05) setView(FIT);
    if (g.multi) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (view.scale <= 1.05 && Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy)) {
      onSwipe(dx < 0 ? -1 : 1);
      return;
    }
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && e.pointerType !== "mouse") {
      const now = e.timeStamp;
      if (now - g.lastTap < DOUBLE_TAP_MS) {
        setView((v) => (v.scale > 1 ? FIT : { scale: 2, x: 0, y: 0 }));
        g.lastTap = 0;
      } else g.lastTap = now;
    }
  };

  return (
    <div
      data-lightbox-stage
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      className="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden px-2 pb-2 md:px-16 md:pb-6"
    >
      {state === "loading" && (
        <p role="status" className="absolute text-sm text-white/70">
          Memuat gambar…
        </p>
      )}
      {state === "error" ? (
        <p role="alert" className="text-sm font-semibold text-white">
          Gambar tidak bisa dimuat.
        </p>
      ) : (
        // The original only for an image the api could preview (has_preview: a raster image it decoded), never SVG/HTML.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={attachmentUrl(a.id)}
          alt={a.file_name}
          draggable={false}
          onLoad={() => setState("ready")}
          onError={() => setState("error")}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          className={cn("max-h-full max-w-full object-contain transition-opacity duration-150 ease-out", state === "loading" && "opacity-0")}
        />
      )}
    </div>
  );
}
