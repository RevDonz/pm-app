// Project key rules (same as the server: ^[A-Z][A-Z0-9]{1,9}$) and the
// suggestion shown while the name is typed.

export const KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;
export const KEY_ERROR = "Kode proyek harus 2–10 huruf/angka, diawali huruf";

/** Normalises like the server does (trim, uppercase) and returns the error text, or null when valid. */
export function validateKey(key: string): string | null {
  return KEY_RE.test(key.trim().toUpperCase()) ? null : KEY_ERROR;
}

/**
 * "Billing Portal" -> "BP", "Billing" -> "BILL". Letters and digits only
 * (accents folded), starts with a letter, at most 10 characters. May be
 * shorter than 2 characters for tiny names; the form then asks for an edit.
 */
export function suggestKey(name: string): string {
  const words = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return "";
  const clean = (k: string) => k.replace(/^[0-9]+/, "");
  const primary = clean(words.length > 1 ? words.map((w) => w[0]).join("") : words[0].slice(0, 4)).slice(0, 10);
  if (primary.length >= 2) return primary;
  // Leading digits ate the suggestion ("3D Printing"): use the letters that follow.
  const fallback = clean(words.join("")).slice(0, 4);
  return fallback.length >= 2 ? fallback : "";
}
