// The last place focus can go back to when the element it belonged to is gone
// (a card archived from the List view, a snackbar over a column not on
// screen): the page's main region. <main> is not focusable by itself; it gets
// tabindex="-1" for as long as it holds focus, so clicks inside it never
// steal focus otherwise.

/** Focuses the page's <main> (no visible ring); false when there is none. */
export function focusMain(): boolean {
  const main = document.querySelector<HTMLElement>("main");
  if (!main) return false;
  if (!main.hasAttribute("tabindex")) {
    main.setAttribute("tabindex", "-1");
    main.style.outline = "none";
    main.addEventListener(
      "blur",
      () => {
        main.removeAttribute("tabindex");
        main.style.outline = "";
      },
      { once: true },
    );
  }
  main.focus({ preventScroll: true });
  return true;
}
