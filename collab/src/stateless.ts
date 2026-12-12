/**
 * Stateless messages collab → web on a page's connections (§5.6.7, G78). The
 * JSON is exact: the web matches on these strings.
 */
export type StatelessMsg =
  | { type: "saved"; content_rev: number }
  | { type: "save_failing" }
  | { type: "save_rejected" }
  | { type: "page_full" }
  /**
   * The page is close to 2 MiB and was measured less than a second ago: this
   * update was not applied; it may fit after the next measurement (T16, CR N2).
   * Not a "full" page; the web may retry by reconnecting.
   */
  | { type: "page_busy" };

/** The exact wire JSON, keys in a fixed order. */
export function encodeStateless(msg: StatelessMsg): string {
  return msg.type === "saved"
    ? JSON.stringify({ type: "saved", content_rev: msg.content_rev })
    : JSON.stringify({ type: msg.type });
}
