"use client";

import { Copy } from "lucide-react";
import { useId, useState } from "react";
import { Button, type ButtonProps } from "@/components/ui/Button";

/** Copies text; without the Clipboard API (a page over plain http) the old way, from a field of its own. */
export async function copyText(text: string, near: HTMLElement = document.body): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // below
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.className = "fixed opacity-0";
  if (near === document.body) near.append(field);
  else near.after(field); // inside an open dialog, which keeps the focus to itself
  field.select();
  let done = false;
  try {
    done = document.execCommand("copy");
  } catch {
    // done stays false
  }
  field.remove();
  near.focus();
  return done;
}

/**
 * "Salin isi sebagai teks": the way out for text that cannot be stored. It must not fail quietly, so when the
 * browser refuses to copy, the text itself is shown to be copied by hand.
 */
export function CopyTextButton({ text, ...rest }: { text: () => string } & Omit<ButtonProps, "onClick" | "children">) {
  // text null: the page could not even be turned into text.
  const [result, setResult] = useState<{ ok: boolean; text: string | null; n: number } | null>(null);
  const id = useId();
  return (
    <>
      <Button
        variant="secondary"
        {...rest}
        onClick={async (e) => {
          const near = e.currentTarget;
          let t: string | null = null;
          try {
            t = text();
          } catch (err) {
            console.error(err);
          }
          const ok = t !== null && (await copyText(t, near));
          setResult((r) => ({ ok, text: t, n: (r?.n ?? 0) + 1 }));
        }}
      >
        <Copy aria-hidden className="size-4" />
        Salin isi sebagai teks
      </Button>
      <span role="status" className="text-sm font-semibold empty:hidden">
        {/* Keyed: copying a second time is announced again. */}
        {result && <span key={result.n}>{result.ok ? "Isi disalin." : result.text === null ? "Isi tidak bisa disalin." : "Isi tidak bisa disalin otomatis. Blok teks di bawah ini, lalu salin."}</span>}
      </span>
      {result && !result.ok && result.text !== null && (
        <label htmlFor={id} className="w-full basis-full text-sm">
          <span className="sr-only">Isi halaman</span>
          <textarea id={id} readOnly rows={6} value={result.text} onFocus={(e) => e.currentTarget.select()} className="w-full rounded-control border border-border-strong bg-surface p-2 text-base text-text" />
        </label>
      )}
    </>
  );
}
