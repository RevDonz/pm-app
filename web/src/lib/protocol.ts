// Protocol version gate (spec §5.2). The api sends its `protocol` on the
// `subscribed` frame and the snapshot; a server newer than this bundle means
// the tab runs an outdated app and must be reloaded. Absent or lower (rolling
// update: api first, then web) is never outdated. Once outdated, it stays so
// until the page reloads.

import { useSyncExternalStore } from "react";

/** Must match events.ProtocolVersion in the api. */
export const PROTOCOL_VERSION = 4;

let outdated = false;
const listeners = new Set<() => void>();

/** Feeds the protocol version the server reported (undefined: an older api that sends none). */
export function setServerProtocol(n: number | undefined): void {
  if (outdated || typeof n !== "number" || !(n > PROTOCOL_VERSION)) return;
  outdated = true;
  listeners.forEach((l) => l());
}

export function isAppOutdated(): boolean {
  return outdated;
}

export function subscribeAppOutdated(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True once the server reported a newer protocol than this bundle. */
export function useAppOutdated(): boolean {
  return useSyncExternalStore(subscribeAppOutdated, isAppOutdated, () => false);
}

/** Tests only. */
export function _resetProtocolForTests(): void {
  outdated = false;
}
