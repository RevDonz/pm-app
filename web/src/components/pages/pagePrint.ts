// "Cetak / Simpan PDF": a copy of the title and the text, a child of <body> that only the print styles show
// (globals.css). Printing that instead of the screen leaves out everything else, also carets and the columns that
// scroll by themselves.

import type { Json, Member } from "@/lib/types";
import { renderPageContent } from "./PageContent";
import { fileStem } from "./pageExport";

let restoreTitle = () => {};

export function removePrintCopy(): void {
  restoreTitle();
  document.querySelector("body > [data-print-root]")?.remove();
}

/** (Re)draws the copy; also for Ctrl+P (beforeprint). */
export function preparePrint(title: string, content: Json | null, members: Map<string, Member>): void {
  document.querySelector("body > [data-print-root]")?.remove();
  const root = document.createElement("div");
  root.dataset.printRoot = "";
  root.dataset.theme = "light"; // tokens.css: light colours on paper, also in dark mode
  const heading = document.createElement("h1");
  heading.textContent = title;
  const text = document.createElement("div");
  text.className = "text-base break-words whitespace-pre-wrap text-text";
  text.append(...renderPageContent(content, members));
  // On paper a link cannot be followed: its address comes after it, unless its text is the address.
  for (const a of text.querySelectorAll("a")) {
    const address = a.getAttribute("href")!.replace(/^mailto:/i, "");
    if (a.textContent !== address && a.textContent !== a.getAttribute("href")) a.dataset.printHref = address;
  }
  root.append(heading, text);
  document.body.append(root);
}

export function printPage(title: string, content: Json | null, members: Map<string, Member>): void {
  preparePrint(title, content, members);
  // The browser offers the tab's title as the name of the PDF.
  restoreTitle();
  const before = document.title;
  const name = fileStem(title);
  const restore = () => {
    restoreTitle = () => {};
    window.removeEventListener("afterprint", restore);
    if (document.title === name) document.title = before;
  };
  restoreTitle = restore;
  document.title = name;
  window.addEventListener("afterprint", restore);
  window.print();
}
