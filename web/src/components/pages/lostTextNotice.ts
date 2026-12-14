// Text that the tab still holds and will not send by itself, after its page was left. The notice stays: it is
// the only way to that text. Only its owner gets the copy.

import { dismissSnackbar, getSnackbar, showSnackbar } from "@/lib/snackbar";
import type { Member } from "@/lib/types";
import type { KeptText } from "./collabSession";
import { copyAsText } from "./copyAsText";
import { copyText } from "./CopyTextButton";

/** Who is signed in was asked this recently: copy inside the click itself, as some browsers insist. */
const ASKED_MS = 30_000;

/** Returns what takes the notice away. */
export function lostTextNotice(title: string, kept: KeptText, members: ReadonlyMap<string, Member>): () => void {
  let id: number | undefined;
  let askedAt = 0;
  let withdrawn = false;
  const hide = () => {
    if (id !== undefined) dismissSnackbar(id);
  };
  const show = () => {
    if (withdrawn) return;
    hide();
    showSnackbar({ text: `Ketikan Anda di "${title}" tidak bisa disimpan.`, action: { label: "Salin isi", run: () => void copy() }, sticky: true });
    id = getSnackbar()!.id;
  };
  /** A word on top; the notice is there again when it goes. */
  const sayAndStay = (text: string) => {
    if (withdrawn) return;
    show();
    showSnackbar({ text });
  };
  async function copy() {
    if (Date.now() - askedAt > ASKED_MS) {
      if (!(await kept.ownerHere())) return sayAndStay("Ketikan itu hanya bisa disalin oleh penulisnya.");
      askedAt = Date.now();
    }
    let done = false;
    try {
      done = await copyText(copyAsText(kept.doc, members));
    } catch (err) {
      console.error(err);
    }
    if (!done) return sayAndStay("Isi tidak bisa disalin. Coba lagi.");
    hide();
    kept.copied();
    showSnackbar({ text: "Isi disalin." });
  }
  show();
  return () => {
    withdrawn = true;
    hide();
  };
}
