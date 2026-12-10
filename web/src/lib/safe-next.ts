/**
 * Returns `next` only when it is a same-origin absolute path. Anything else
 * (protocol-relative, backslash tricks, absolute URLs, control characters that
 * browsers strip before parsing) falls back to "/".
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/")) return "/";
  if (next.startsWith("//") || next.startsWith("/\\")) return "/";
  if (/[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  return next;
}
