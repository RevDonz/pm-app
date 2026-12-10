export type ResolvedTheme = "light" | "dark";

export const THEME_CACHE_KEY = "pm-theme";

/** Anything but an explicit light/dark choice follows the OS (also the default for new users). */
export function resolveTheme(pref: string | null | undefined, prefersDark: boolean): ResolvedTheme {
  if (pref === "dark") return "dark";
  if (pref === "light") return "light";
  return prefersDark ? "dark" : "light";
}

function osPrefersDark(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Sets data-theme on <html> and caches the preference for the next first paint. */
export function applyTheme(pref: string): ResolvedTheme {
  const resolved = resolveTheme(pref, osPrefersDark());
  document.documentElement.dataset.theme = resolved;
  try {
    localStorage.setItem(THEME_CACHE_KEY, pref);
  } catch {
    /* storage may be unavailable (private mode); the theme still applies */
  }
  return resolved;
}

/** Re-resolves data-theme when the OS scheme flips, but only while the preference is "system" (or unset). */
export function syncSystemTheme(): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = () => {
    let pref: string | null = null;
    try {
      pref = localStorage.getItem(THEME_CACHE_KEY);
    } catch {
      /* treat as unset */
    }
    if (pref === "light" || pref === "dark") return;
    document.documentElement.dataset.theme = resolveTheme(pref, mq.matches);
  };
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/**
 * Inline script run before hydration, so the page never flashes the wrong theme.
 * Must stay self-contained (it is serialised into the HTML). No cached value
 * means "system".
 */
export const themeInitScript = `(function(){try{var p=localStorage.getItem(${JSON.stringify(
  THEME_CACHE_KEY,
)});var d=window.matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.dataset.theme=p==="dark"||(p!=="light"&&d)?"dark":"light"}catch(e){document.documentElement.dataset.theme="light"}})()`;
