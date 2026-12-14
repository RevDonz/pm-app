"use client";

import type { Editor } from "@tiptap/react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { isAllowedPageHref } from "./pageSchema";

const INVALID = "Alamat tidak valid. Contoh: https://contoh.co.id";

/** What somebody types as an address: "contoh.co.id" means https, "nama@contoh.co.id" is an email. */
function asHref(typed: string): string | null {
  const t = typed.trim();
  const href = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t) ? t : /^[^\s/@]+@[^\s/@]+\.[^\s/@]+$/.test(t) ? `mailto:${t}` : `https://${t}`;
  return t && isAllowedPageHref(href) ? href : null;
}

/** "Tautan": the address for the selected text, or for the link the caret is in; nothing selected: the address itself is the text. */
export function LinkDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const id = useId();
  const current: unknown = editor.getAttributes("link").href;
  const [value, setValue] = useState(typeof current === "string" && isAllowedPageHref(current) ? current : "");
  const [error, setError] = useState(false);
  const linked = editor.isActive("link");

  const close = (change?: () => void) => {
    onClose();
    change?.();
  };
  const submit = () => {
    const href = asHref(value);
    if (!href) return setError(true);
    close(() => {
      const chain = editor.chain().focus().extendMarkRange("link");
      if (editor.state.selection.empty && !linked) chain.insertContent([{ type: "text", text: value.trim(), marks: [{ type: "link", attrs: { href } }] }, { type: "text", text: " " }]).run();
      else chain.setLink({ href }).run();
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && close()}
      title="Tautan"
      onCloseAutoFocus={(e) => {
        e.preventDefault(); // back to the text, where the caret was
        if (!editor.isDestroyed) editor.commands.focus();
      }}
    >
      <form
        className="mt-3 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label htmlFor={id} className="text-sm font-semibold">
          Alamat
        </label>
        <input
          id={id}
          type="text"
          inputMode="url"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://"
          value={value}
          aria-invalid={error || undefined}
          aria-describedby={error ? `${id}-e` : undefined}
          onChange={(e) => {
            setValue(e.target.value);
            setError(false);
          }}
          className="-mt-2 min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-lg text-text md:min-h-9 md:text-base"
        />
        {error && (
          <p id={`${id}-e`} role="alert" className="text-sm font-semibold text-danger">
            {INVALID}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {linked && (
            <Button variant="secondary" onClick={() => close(() => editor.chain().focus().extendMarkRange("link").unsetLink().run())}>
              Hapus tautan
            </Button>
          )}
          <Button type="submit">Simpan</Button>
        </div>
      </form>
    </Dialog>
  );
}
