"use client";

import { Users } from "lucide-react";
import { useId, useRef } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { pageTitle } from "@/lib/pages";
import type { Member } from "@/lib/types";

const MAX_NAMES = 2;

/** "Budi", "Budi dan Sari", "Budi, Sari, dan 2 orang lain" */
function names(people: Member[]): string {
  const more = people.length - MAX_NAMES;
  const shown = people.slice(0, MAX_NAMES).map((m) => m.name);
  return more > 0 ? `${shown.join(", ")}, dan ${more} orang lain` : shown.join(" dan ");
}

export interface DeletePageDialogProps {
  page: { title: string };
  /** How many live sub-pages go along. */
  subPages: number;
  /** Other people who have the page open now; their last seconds of typing may be lost. */
  people: Member[];
  /** Other people who have one of its sub-pages open. */
  subPeople: Member[];
  /** Hapus. The caller sends the delete and places the focus; `onClose` follows. */
  onConfirm: () => void;
  onClose: () => void;
  /** Puts the focus back after Batal or Esc, or when the page went away under the dialog. */
  returnFocus: () => void;
}

/** "Hapus halaman …?" (spec §5.6.9), for the ⋯ of the list and of the page itself: see PagesShell's askDelete. */
export function DeletePageDialog({ page, subPages, people, subPeople, onConfirm, onClose, returnFocus }: DeletePageDialogProps) {
  const noteId = useId();
  const confirmed = useRef(false);
  const open = [people.length > 0 && `${names(people)} sedang membuka halaman ini.`, subPeople.length > 0 && `${names(subPeople)} sedang membuka sub-halamannya.`].filter(Boolean).join(" ");
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Hapus halaman "${pageTitle(page)}"?`}
      description={`Halaman ini ${subPages > 0 ? `dan ${subPages} sub-halamannya ` : ""}dipindah ke Sampah dan bisa dipulihkan selama 30 hari.`}
      className="break-words"
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        if (!confirmed.current) returnFocus();
      }}
    >
      {/* The live region is always there, so it says who opens the page while the dialog is up. */}
      <div role="status">
        {open && (
          <p id={noteId} data-delete-people="" className="mt-3 flex items-start gap-2 rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg">
            <Users aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0">{open}</span>
          </p>
        )}
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>
          Batal
        </Button>
        <Button
          variant="danger"
          aria-describedby={open ? noteId : undefined}
          onClick={() => {
            if (confirmed.current) return;
            confirmed.current = true;
            onConfirm();
            onClose();
          }}
        >
          Hapus
        </Button>
      </div>
    </Dialog>
  );
}
