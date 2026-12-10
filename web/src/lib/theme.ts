export type ResolvedTheme = "light" | "dark";

export const THEME_CACHE_KEY = "pm-theme";

export function resolveTheme(pref: string, prefersDark: boolean): ResolvedTheme {
  if (pref === "dark") return "dark";
  if (pref === "system") return prefersDark ? "dark" : "light";
  return "light";
}

/** Sets data-theme on <html> and caches the preference for the next first paint. */
export function applyTheme(pref: string): ResolvedTheme {
  const prefersDark =
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = resolveTheme(pref, prefersDark);
  document.documentElement.dataset.theme = resolved;
  try {
    localStorage.setItem(THEME_CACHE_KEY, pref);
  } catch {
    /* storage may be unavailable (private mode); the theme still applies */
  }
  return resolved;
}

/**
 * Inline script run before hydration, so the page never flashes the wrong theme.
 * Must stay self-contained (it is serialised into the HTML).
 */
export const themeInitScript = `(function(){try{var p=localStorage.getItem(${JSON.stringify(
  THEME_CACHE_KEY,
)});var d=window.matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.dataset.theme=p==="dark"||(p==="system"&&d)?"dark":"light"}catch(e){document.documentElement.dataset.theme="light"}})()`;
