// Live in-app notification state: the unread count (initially and after every
// reconnect from GET /api/notifications/unread-count) plus the newest
// notifications pushed over the socket ({"type":"notification"} frames).

import { useSyncExternalStore } from "react";
import type { Notification } from "@/lib/types";

export const LATEST_MAX = 50;

export interface NotificationState {
  unreadCount: number;
  latest: Notification[];
}

const initial: NotificationState = { unreadCount: 0, latest: [] };
let state = initial;
const listeners = new Set<() => void>();

function set(next: NotificationState) {
  state = next;
  listeners.forEach((l) => l());
}

export const notificationStore = {
  getSnapshot: (): NotificationState => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** A new notification arrived over the socket. */
  push(n: Notification) {
    if (state.latest.some((x) => x.id === n.id)) return;
    set({ unreadCount: state.unreadCount + 1, latest: [n, ...state.latest].slice(0, LATEST_MAX) });
  },
  /** Authoritative count from the server (fetch, or after marking read). */
  setUnreadCount(n: number) {
    if (n !== state.unreadCount) set({ ...state, unreadCount: Math.max(0, n) });
  },
  reset() {
    set(initial);
  },
};

export function useNotifications(): NotificationState {
  return useSyncExternalStore(notificationStore.subscribe, notificationStore.getSnapshot, () => initial);
}
