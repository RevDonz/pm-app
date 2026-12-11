// The last place focus can go back to when the element it belonged to is gone
// (a card archived from the List view, a snackbar over a column not on
// screen): the page's main region. <main> is not focusable by itself; it gets
// tabindex="-1" for as long as it holds focus, so clicks inside it never
// steal focus otherwise.

/** Focuses the page's <main> (no visible ring); false when there is none or it did not take the focus. */
export function focusMain(): boolean {
  const main = document.querySelector<HTMLElement>("main");
  if (!main) return false;
  const added = !main.hasAttribute("tabindex");
  const undo = () => {
    main.removeAttribute("tabindex");
    main.style.outline = "";
  };
  if (added) {
    main.setAttribute("tabindex", "-1");
    main.style.outline = "none";
    main.addEventListener("blur", undo, { once: true });
  }
  main.focus({ preventScroll: true });
  // Focus did not land (e.g. a modal elsewhere keeps it): no blur will come, so take the tabindex back now.
  if (added && document.activeElement !== main) {
    main.removeEventListener("blur", undo);
    undo();
    return false;
  }
  return true;
}
