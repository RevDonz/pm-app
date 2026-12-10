import { afterEach, describe, expect, it } from "vitest";
import { THEME_CACHE_KEY, applyTheme, resolveTheme, syncSystemTheme, themeInitScript } from "./theme";

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

describe("resolveTheme", () => {
  it("returns explicit choices unchanged", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
  it("resolves system from prefers-color-scheme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });
  it("falls back to system for unknown or missing values", () => {
    expect(resolveTheme("neon", true)).toBe("dark");
    expect(resolveTheme("neon", false)).toBe("light");
    expect(resolveTheme(null, true)).toBe("dark");
  });
});

describe("applyTheme", () => {
  it("sets data-theme and caches the preference", () => {
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe("dark");
  });
  it("resolves system via matchMedia", () => {
    window.matchMedia = ((q: string) => ({ matches: q.includes("dark") })) as typeof window.matchMedia;
    applyTheme("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_CACHE_KEY)).toBe("system");
  });
});

function mockMedia(dark: boolean) {
  const listeners: Array<() => void> = [];
  const mql = {
    get matches() {
      return dark;
    },
    addEventListener: (_: string, fn: () => void) => listeners.push(fn),
    removeEventListener: () => {},
  };
  window.matchMedia = (() => mql) as unknown as typeof window.matchMedia;
  return { flip: () => { dark = !dark; listeners.forEach((l) => l()); } };
}

describe("syncSystemTheme", () => {
  it("re-resolves when the cached pref is system or absent", () => {
    const m = mockMedia(false);
    const stop = syncSystemTheme();
    m.flip();
    expect(document.documentElement.dataset.theme).toBe("dark");
    stop();
  });
  it("ignores OS changes when the user chose an explicit theme", () => {
    localStorage.setItem(THEME_CACHE_KEY, "light");
    document.documentElement.dataset.theme = "light";
    const m = mockMedia(false);
    const stop = syncSystemTheme();
    m.flip();
    expect(document.documentElement.dataset.theme).toBe("light");
    stop();
  });
});

describe("themeInitScript", () => {
  function run(cache: string | null, dark: boolean) {
    mockMedia(dark);
    if (cache) localStorage.setItem(THEME_CACHE_KEY, cache);
    new Function(themeInitScript)();
    return document.documentElement.dataset.theme;
  }
  it("follows the OS when nothing is cached", () => {
    expect(run(null, true)).toBe("dark");
    expect(run(null, false)).toBe("light");
  });
  it("respects an explicit cached choice", () => {
    expect(run("light", true)).toBe("light");
    expect(run("dark", false)).toBe("dark");
  });
});
