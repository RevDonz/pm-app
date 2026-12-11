"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { dragHasFiles, PASTED, PASTED_IN_COMMENT, pastedFile, pastedImages, startUploads, useUploads, useUploadsDisabled } from "@/lib/attachments";

/** Marks the comment editor (and an edited comment's box): an image pasted there gets the comment wording. */
export const COMMENT_PASTE_SCOPE = "data-attach-paste";

export interface AttachNoticeState {
  text: string;
  /** The upload behind it failed: the text is the reason. */
  failed: boolean;
}

export interface PasteToAttach {
  /** Spread on the panel's body: capture-phase handlers, so the editors never see an image paste or a file drop. */
  panelProps: {
    onPasteCapture: (e: ClipboardEvent<HTMLElement>) => void;
    onDragEnterCapture: (e: DragEvent<HTMLElement>) => void;
    onDragOverCapture: (e: DragEvent<HTMLElement>) => void;
    onDragLeaveCapture: (e: DragEvent<HTMLElement>) => void;
    onDropCapture: (e: DragEvent<HTMLElement>) => void;
  };
  /** Files are being dragged over the panel: show "Lepas untuk melampirkan". */
  dragging: boolean;
  /** The live region's message after a paste (spec §5.6 "Ruling (tempel)"). */
  notice: AttachNoticeState | null;
  dismiss: () => void;
}

/**
 * Paste and drop anywhere in the item panel (spec §5.6, "Ruling (tempel)"):
 *  - an image pasted anywhere, the description and comment editors included,
 *    is uploaded as an attachment instead of going into the text, and
 *    announced ("Gambar ditambahkan sebagai lampiran." or, in a comment
 *    editor, "… lampiran task, bukan di komentar.");
 *  - a paste that carries text is left alone (lib/attachments pastedImages);
 *  - files dragged over the panel show the drop overlay and are uploaded on
 *    drop (a drop never reaches an editor or the browser's "open file").
 * `enabled` false (an archived task or project, or an api below protocol 3)
 * and uploads off on the server: no upload and no overlay; a paste passes
 * through untouched, and a file dragged over the panel is still refused
 * (no drop: the browser must not open the file in place of the app).
 */
export function usePasteToAttach(itemId: string, enabled: boolean): PasteToAttach {
  const qc = useQueryClient();
  const off = useUploadsDisabled();
  const on = enabled && !off;
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const [notice, setNotice] = useState<(AttachNoticeState & { ids: string[] }) | null>(null);

  const upload = useCallback((files: File[]) => startUploads(qc, itemId, files), [qc, itemId]);

  const onPasteCapture = useCallback(
    (e: ClipboardEvent<HTMLElement>) => {
      if (!on) return;
      const images = pastedImages(e.clipboardData);
      if (images.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const now = new Date();
      const ids = upload(images.map((f) => pastedFile(f, now)));
      const inComment = e.target instanceof Element && !!e.target.closest(`[${COMMENT_PASTE_SCOPE}="comment"]`);
      setNotice({ text: inComment ? PASTED_IN_COMMENT : PASTED, failed: false, ids });
    },
    [on, upload],
  );

  const onDragEnterCapture = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (!on || !dragHasFiles(e.dataTransfer)) return;
      depth.current += 1;
      setDragging(true);
    },
    [on],
  );
  const onDragOverCapture = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault(); // allows the drop (and keeps an editor's drop cursor out of it)
      e.stopPropagation();
      e.dataTransfer.dropEffect = on ? "copy" : "none";
    },
    [on],
  );
  const onDragLeaveCapture = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (!on || !dragHasFiles(e.dataTransfer)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    [on],
  );
  const onDropCapture = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault(); // read-only too: no upload, but the browser must not open the file
      e.stopPropagation();
      if (!on) return;
      depth.current = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length > 0) upload(files);
    },
    [on, upload],
  );

  // A drag that ends outside the panel (Esc, dropped elsewhere) never sends dragleave for every enter.
  useEffect(() => {
    if (!dragging) return;
    const reset = () => {
      depth.current = 0;
      setDragging(false);
    };
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
    };
  }, [dragging]);
  if (!on && dragging) setDragging(false);

  // A pasted image that then fails (too big, the 50 limit, …) turns the notice into the reason.
  const uploads = useUploads(itemId);
  const failedText = notice && !notice.failed ? (uploads.find((u) => notice.ids.includes(u.id) && u.state === "failed")?.error ?? null) : null;
  if (notice && failedText) setNotice({ ...notice, text: failedText, failed: true });

  const dismiss = useCallback(() => setNotice(null), []);
  // One object per notice (the bar's 8 s timer and its hover hold key on it).
  const shown = useMemo(() => notice && { text: notice.text, failed: notice.failed }, [notice]);

  return {
    panelProps: { onPasteCapture, onDragEnterCapture, onDragOverCapture, onDragLeaveCapture, onDropCapture },
    dragging: on && dragging,
    notice: shown,
    dismiss,
  };
}
