/**
 * Awareness hardening (§5.6.7, G81): a connection may only publish presence for
 * its own user, each client state at most `maxBytes` of JSON, and may only set
 * or remove clients that are its own user's (or unknown). The web renders names
 * and colours from the member store by `user.id`, never from awareness text.
 */
export function filterAwareness(o: {
  userId: string;
  /** Decoded inbound states, mutated in place (Hocuspocus re-encodes what is left). */
  states: Map<number, Record<string, unknown>>;
  /** Inbound removals, mutated in place. */
  removedClients: Set<number>;
  /** The document's current awareness states. */
  current: Map<number, Record<string, unknown>>;
  maxBytes: number;
}): void {
  for (const [clientId, state] of o.states) {
    // Another user's client id stays theirs (no overwriting someone's presence).
    const existing = o.current.get(clientId);
    const foreign = existing !== undefined && userIdOf(existing) !== o.userId;
    if (foreign || userIdOf(state) !== o.userId || !hasTextLabels(state) || jsonBytes(state) > o.maxBytes) o.states.delete(clientId);
  }
  for (const clientId of o.removedClients) {
    const existing = o.current.get(clientId);
    if (existing && userIdOf(existing) !== o.userId) o.removedClients.delete(clientId);
  }
}

function userIdOf(state: Record<string, unknown> | undefined): unknown {
  const user = state?.user;
  return typeof user === "object" && user !== null ? (user as Record<string, unknown>).id : undefined;
}

/** A name or colour that is there is a string: y-tiptap calls string methods on them, and one throw hides every caret. */
function hasTextLabels(state: Record<string, unknown>): boolean {
  const { name, color } = state.user as { name?: unknown; color?: unknown };
  return [name, color].every((v) => v === undefined || typeof v === "string");
}

function jsonBytes(v: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
