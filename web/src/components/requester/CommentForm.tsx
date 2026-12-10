"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { checkComment, COMMENT_MAX } from "@/lib/requesterPage";

interface Props {
  label: string;
  submitLabel: string;
  requiredMsg: string;
  busy: boolean;
  /** A server-side error to show under the box. */
  error: string | null;
  onSubmit: (comment: string) => void;
  onCancel?: () => void;
  placeholder?: string;
  hint?: string;
  autoFocus?: boolean;
  /** Changing this clears the box (after a successful send). */
  resetKey?: number;
  /** The box's text when it mounts. */
  initialText?: string;
}

export function CommentForm({ label, submitLabel, requiredMsg, busy, error, onSubmit, onCancel, autoFocus, placeholder, hint, resetKey = 0, initialText = "" }: Props) {
  const id = useId();
  const [text, setText] = useState(initialText);
  const [local, setLocal] = useState<string | null>(null);
  const [seen, setSeen] = useState(resetKey);
  if (seen !== resetKey) {
    setSeen(resetKey);
    setText("");
    setLocal(null);
  }
  const count = [...text].length;
  const shown = local ?? error;
  return (
    <form
      noValidate
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const c = checkComment(text, requiredMsg);
        if (!c.ok) return setLocal(c.error);
        setLocal(null);
        onSubmit(c.value);
      }}
    >
      <label htmlFor={id} className="text-lg font-semibold">
        {label}
      </label>
      <textarea
        id={id}
        value={text}
        rows={4}
        placeholder={placeholder}
        autoFocus={autoFocus}
        aria-invalid={shown ? true : undefined}
        aria-describedby={`${hint ? `${id}-hint ` : ""}${id}-count${shown ? ` ${id}-err` : ""}`}
        onChange={(e) => {
          setText(e.target.value);
          setLocal(null);
        }}
        className="min-h-28 w-full resize-y rounded-control border border-border-strong bg-surface px-3 py-2 text-lg text-text placeholder:text-muted"
      />
      {hint && (
        <p id={`${id}-hint`} className="text-base text-muted">
          {hint}
        </p>
      )}
      <p id={`${id}-count`} className={`text-right text-base ${count > COMMENT_MAX ? "font-semibold text-danger" : "text-muted"}`}>
        {count}/{COMMENT_MAX}
      </p>
      {shown && (
        <p id={`${id}-err`} role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-base font-semibold text-danger">
          {shown}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" size="lg" loading={busy} disabled={busy} className="text-lg sm:flex-1">
          {submitLabel}
        </Button>
        {onCancel && (
          <Button size="lg" variant="secondary" disabled={busy} onClick={onCancel} className="text-lg sm:flex-1">
            Batal
          </Button>
        )}
      </div>
    </form>
  );
}
