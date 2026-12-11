// "Salin tautan" of a task, shared by the panel's ⋯ menu and the palette.

export const LINK_COPIED = "Tautan task disalin.";
export const LINK_COPY_FAILED = "Gagal menyalin tautan.";

/** The task's address: its project's board with the panel open (`/p/KEY?item=KEY-N`), on this origin. */
export function taskUrl(projectKey: string, itemKey: string): string {
  return `${window.location.origin}/p/${encodeURIComponent(projectKey)}?item=${encodeURIComponent(itemKey)}`;
}

/** Copies the task's address to the clipboard; resolves to the message to show (copied, or why not). */
export async function copyTaskLink(projectKey: string, itemKey: string): Promise<string> {
  if (!navigator.clipboard) return LINK_COPY_FAILED;
  try {
    await navigator.clipboard.writeText(taskUrl(projectKey, itemKey));
    return LINK_COPIED;
  } catch {
    return LINK_COPY_FAILED;
  }
}
