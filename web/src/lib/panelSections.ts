// Folding of the task panel's sections: the defaults, the user's choices
// (kept in this browser) and the links that point into a section.

export type SectionKey = "subtasks" | "relations" | "attachments" | "requester" | "comments" | "activity";

export const PANEL_SECTIONS_KEY = "pm-panel-sections";

/** On a phone every section starts folded (spec §7); on a wider screen all but Aktivitas are open. */
export function defaultSections(phone: boolean): Record<SectionKey, boolean> {
  return { subtasks: !phone, relations: !phone, attachments: !phone, requester: !phone, comments: !phone, activity: false };
}

/** The choices this browser could not store (private mode, storage full): they last as long as the tab. */
const memory: Partial<Record<SectionKey, boolean>> = {};

function stored(): Partial<Record<SectionKey, boolean>> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PANEL_SECTIONS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object") return {};
    const known = Object.keys(defaultSections(false)) as SectionKey[];
    const values = parsed as Record<string, unknown>;
    return Object.fromEntries(known.filter((k) => typeof values[k] === "boolean").map((k) => [k, values[k]]));
  } catch {
    return {}; // storage disabled or unreadable
  }
}

/** Only the sections the user has folded or unfolded; the others follow the screen's default. */
export function readSectionChoices(): Partial<Record<SectionKey, boolean>> {
  return { ...stored(), ...memory };
}

export function saveSectionChoice(key: SectionKey, open: boolean): void {
  try {
    localStorage.setItem(PANEL_SECTIONS_KEY, JSON.stringify({ ...stored(), [key]: open }));
    delete memory[key];
  } catch {
    memory[key] = open;
  }
}

/** A link into the comments ("…?item=KEY#komentar"); the api writes the same one in notification emails. */
export const COMMENTS_HASH = "#komentar";

/** The section a link points into: shown for that visit, whatever the stored choice says. */
export function sectionFromHash(hash: string): SectionKey | null {
  return hash === COMMENTS_HASH ? "comments" : hash === "#aktivitas" ? "activity" : null;
}
