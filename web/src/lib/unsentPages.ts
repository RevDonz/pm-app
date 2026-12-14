// The open page documents of this tab, by page. A document whose last changes never reached the collab server
// outlives its screen here: someone who loses the network and opens the board must not lose what they typed
// (components/pages/collabSession.ts sends it later and lets go). So does one whose page ended (deleted, access
// taken away) with text nobody stored: it waits to be copied. In memory only (G21): it ends with the tab,
// with logging out, and with another person signing in. This file knows nothing of Yjs, so the shell can drop
// them without loading the editor.

export interface KeptPage {
  readonly pageId: string;
  readonly userId: string;
  /** Disconnects and forgets, sent or not. */
  drop(): void;
}

const pages = new Map<string, KeptPage>();
/** Ended: never given out again for their page, only kept. */
const stranded = new Set<KeptPage>();
const all = () => [...pages.values(), ...stranded];

export const unsentPages = {
  /** The document of this page, kept for this person. Anybody else's goes: one person uses the tab at a time. */
  get(pageId: string, userId: string): KeptPage | undefined {
    for (const p of all()) if (p.userId !== userId) p.drop();
    return pages.get(pageId);
  },
  put(p: KeptPage): void {
    pages.set(p.pageId, p);
  },
  remove(p: KeptPage): void {
    if (pages.get(p.pageId) === p) pages.delete(p.pageId);
    stranded.delete(p);
  },
  strand(p: KeptPage): void {
    this.remove(p);
    stranded.add(p);
  },
  /** On logout. */
  dropAll(): void {
    for (const p of all()) p.drop();
  },
};
