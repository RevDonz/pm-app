// "Bagikan task": the member calls that switch a task's public link, and the
// public shape of a shared task (/s/{token}).

import { apiFetch, newMutationId } from "./api";
import type { Json, StatusCategory } from "./types";

export interface TaskShare {
  is_public: boolean;
  /** The full link while public, else null. */
  url: string | null;
}

/** All a public reader gets of a task. The api answers nothing else. */
export interface SharedTask {
  kind: "task";
  key: string;
  title: string;
  description: Json | null;
  /** The status category. */
  status: StatusCategory;
  due_date: string | null;
  /** null without sub-tasks. */
  subtasks: { done: number; total: number } | null;
  attachments: SharedFile[];
}

export interface SharedFile {
  id: string;
  file_name: string;
  size_bytes: number;
  has_preview: boolean;
}

const TIMEOUT_MS = 15_000;

const sharePath = (itemId: string) => `/api/items/${encodeURIComponent(itemId)}/share`;

export function fetchTaskShare(itemId: string, signal?: AbortSignal): Promise<TaskShare> {
  return apiFetch(sharePath(itemId), { signal, timeoutMs: TIMEOUT_MS });
}

/** On (a new link, unless it is on already) or off (the link is dead at once). */
export function setTaskShare(itemId: string, on: boolean): Promise<TaskShare> {
  return apiFetch(sharePath(itemId), { method: on ? "POST" : "DELETE", mutationId: newMutationId(), timeoutMs: TIMEOUT_MS });
}

/** A file of a shared task, or its preview: only through the link's own route. */
export function sharedFileUrl(token: string, id: string, thumb = false): string {
  return `/api/share/${encodeURIComponent(token)}/files/${encodeURIComponent(id)}${thumb ? "/thumb" : ""}`;
}
