// TypeScript mirrors of the Go API DTOs (api/internal/{auth,projects,items,comments,notify}).
// ids are UUIDv7 strings, timestamps RFC 3339 strings, `Json` is an opaque
// TipTap/ProseMirror document.

import type { EmailKind } from "@/lib/emailPrefs";

export type Json = unknown;

export type Role = "admin" | "member";
export type ThemePref = "light" | "dark" | "system";

/** auth.User (GET /api/me, login, accept invite). */
export interface User {
  id: string;
  email: string;
  name: string;
  handle: string;
  role: Role;
  avatar_color: string;
  theme: ThemePref;
  email_notifications: boolean;
  email_notify_kinds: EmailKind[];
}

/** projects.Project */
export interface Project {
  id: string;
  key: string;
  name: string;
  emoji: string;
  is_private: boolean;
  created_at: string;
}

export type StatusCategory =
  | "backlog"
  | "unstarted"
  | "started"
  | "review"
  | "awaiting_confirmation"
  | "done"
  | "cancelled";

/** projects.Status */
export interface Status {
  id: string;
  name: string;
  category: StatusCategory;
  position: number;
  color: string;
}

/** projects.Label */
export interface Label {
  id: string;
  project_id: string;
  name: string;
  color: string;
}

/** projects.Member (snapshot and GET /projects/{id}/members) */
export interface Member {
  id: string;
  name: string;
  handle: string;
  avatar_color: string;
  role: Role;
}

export type ItemType = "task" | "bug" | "feature";
export type Priority = "none" | "low" | "medium" | "high" | "urgent";

/** items.Confirmation: latest confirmation round, any status. */
export interface Confirmation {
  id: string;
  round: number;
  status: string;
  expires_at: string;
  note: string | null;
}

/** items.LastEmail: latest requester-facing outbox row. */
export interface LastEmail {
  outbox_id: string;
  kind: string;
  status: string;
  updated_at: string;
}

/** items.Requester: null when the item has neither a requester name nor an email; `email` is "" for a name-only requester. */
export interface Requester {
  name: string;
  email: string;
  confirmation: Confirmation | null;
  last_email: LastEmail | null;
}

/** items.Bug: null unless the item is a bug. */
export interface Bug {
  severity: string | null;
  app_version: string | null;
  environment: string | null;
  steps: string | null;
}

/**
 * items.DTO: the lean item of the snapshot, events and most mutation
 * responses. It carries no description doc, only whether there is one and its
 * revision; the doc comes from GET /api/items/{id} (ItemFull). Both fields are
 * undefined on an event stored before the lean DTO ("unknown": fetch it).
 */
export interface Item {
  id: string;
  project_id: string;
  number: number;
  key: string;
  type: ItemType;
  title: string;
  has_description?: boolean;
  description_rev?: number;
  status_id: string;
  priority: Priority;
  sort_key: string;
  due_date: string | null;
  assignee_ids: string[];
  label_ids: string[];
  created_by: string;
  requester: Requester | null;
  bug: Bug | null;
  version: number;
  created_at: string;
  updated_at: string;
}

/** items.FullDTO: GET /api/items/{id}, a PATCH that sent description, the 409 version_conflict body. */
export type ItemFull = Item & { description: Json | null };

/** comments.Comment */
export interface Comment {
  id: string;
  item_id: string;
  kind: string;
  author_user_id: string | null;
  /** Author of an imported (system) comment, e.g. "Budi (Trello)"; the member name on member comments. */
  author_label?: string | null;
  requester_name: string | null;
  body: Json;
  body_text: string;
  to_requester: boolean;
  version: number;
  created_at: string;
  edited_at: string | null;
}

/** items.Activity */
export interface Activity {
  id: string;
  item_id: string | null;
  actor_user_id: string | null;
  actor_label: string | null;
  kind: string;
  data: Json;
  created_at: string;
}

/** notify.Notification */
export interface Notification {
  id: string;
  item_id: string;
  item_key: string;
  item_title: string;
  project_key: string;
  kind: string;
  actor_label: string | null;
  data: Json;
  created_at: string;
  read_at: string | null;
  excerpt: string | null;
}

/** projects.Snapshot (GET /projects/{id}/snapshot) */
export interface Snapshot {
  project: Project;
  statuses: Status[];
  labels: Label[];
  members: Member[];
  items: Item[];
  seq: number;
  /** events.ProtocolVersion of the api; absent on an api older than protocol 2. */
  protocol?: number;
}

/** GET /api/notifications/unread-count */
export interface UnreadCount {
  unread_count: number;
}
