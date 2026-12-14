import { pastedImages } from "@/lib/attachments";

/**
 * editorProps for both editors: an image paste or a file drop never goes into
 * the text (spec §5.6 "Ruling (tempel)"; there is no image node). Inside the
 * item panel usePasteToAttach takes them first and uploads them as
 * attachments; this only makes sure nothing reaches the document (or the
 * browser's "open the dropped file") when the panel does not take them, e.g.
 * on an archived task. A paste that carries text stays a text paste.
 */
export const FILE_GUARD = {
  handlePaste: (_view: unknown, e: ClipboardEvent) => pastedImages(e.clipboardData).length > 0,
  handleDrop: (_view: unknown, e: DragEvent) => (e.dataTransfer?.files?.length ?? 0) > 0,
};
