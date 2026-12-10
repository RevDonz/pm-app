// Remote-change highlight: a card changed by someone else gets the
// `remote-flash` class (1.5 s accent outline, globals.css) instead of a toast.
// Disabled under prefers-reduced-motion by the stylesheet.

export const REMOTE_FLASH_CLASS = "remote-flash";
export const REMOTE_FLASH_MS = 1500;

const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

/** Flashes a visible element; a second change during the flash restarts it. */
export function flashRemote(el: HTMLElement | null | undefined): void {
  if (!el) return;
  const prev = timers.get(el);
  if (prev) clearTimeout(prev);
  el.classList.remove(REMOTE_FLASH_CLASS);
  void el.offsetWidth; // restart the CSS animation
  el.classList.add(REMOTE_FLASH_CLASS);
  timers.set(
    el,
    setTimeout(() => {
      el.classList.remove(REMOTE_FLASH_CLASS);
      timers.delete(el);
    }, REMOTE_FLASH_MS),
  );
}
