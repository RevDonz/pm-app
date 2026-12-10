"use client";

import { useEffect, useRef } from "react";

/** Form-level error. Takes focus when it appears so keyboard and screen-reader users land on it. */
export function FormError({ message }: { message: string | null }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (message) ref.current?.focus();
  }, [message]);
  if (!message) return null;
  return (
    <p
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger"
    >
      {message}
    </p>
  );
}
