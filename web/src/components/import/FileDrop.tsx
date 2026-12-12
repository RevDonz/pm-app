"use client";

import { FileText, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/components/ui/cn";
import { formatSize } from "@/lib/attachments";

/**
 * Step 1's file field: a real file input (keyboard, phone, screen reader) under a drop area. Choosing a file
 * sends nothing; the wizard does that on Lanjut.
 */
export function FileDrop({
  kind,
  accept,
  file,
  disabled = false,
  describedBy,
  onPick,
}: {
  /** "CSV" or "JSON". */
  kind: string;
  accept: string;
  file: { name: string; size: number } | null;
  disabled?: boolean;
  describedBy?: string;
  onPick: (file: File) => void;
}) {
  const [over, setOver] = useState(false);

  // A file dropped next to the area would open in the tab and throw the wizard away.
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
    };
  }, []);

  return (
    <label
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const f = e.dataTransfer.files[0];
        if (f && !disabled) onPick(f);
      }}
      className={cn(
        "flex flex-col items-center gap-2 rounded-card border-2 border-dashed px-4 py-8 text-center text-base",
        "has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent",
        over ? "border-accent bg-accent/10" : "border-border-strong",
        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-bg",
      )}
    >
      <input
        type="file"
        accept={accept}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(e) => {
          const f = e.target.files?.[0];
          // Cleared first, so the same file can be picked again after it was changed on disk.
          if (f) onPick(f);
          try {
            e.target.value = "";
          } catch {
            // nothing to clear
          }
        }}
        className="sr-only"
      />
      {file ? (
        <>
          <FileText aria-hidden className="size-6 text-accent-text" />
          <span className="max-w-full font-semibold [overflow-wrap:anywhere]" data-testid="picked-file">
            <bdi>{file.name}</bdi> <span className="whitespace-nowrap font-normal text-muted">· {formatSize(file.size)}</span>
          </span>
          <span className="text-sm font-semibold text-accent-text underline underline-offset-2">Pilih berkas lain</span>
        </>
      ) : (
        <>
          <Upload aria-hidden className="size-6 text-muted" />
          <span>
            Seret berkas ekspor {kind} ke sini atau <span className="font-semibold text-accent-text underline underline-offset-2">pilih berkas</span> · maks. 20 MB
          </span>
        </>
      )}
    </label>
  );
}
