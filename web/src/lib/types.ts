// TypeScript mirrors of the Go API DTOs (api/internal/{auth,projects,items,comments,notify}).
// ids are UUIDv7 strings, timestamps RFC 3339 strings, `Json` is an opaque
// TipTap/ProseMirror document.

import type { Layout } from "./layouts";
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
  /** Fase 2: set while the project is archived; absent from a 1.1 api. */
  archived_at?: string | null;
  /** Fase 2: 7/14/30/60/90 days, or null (off); absent from a 1.1 api. */
  auto_archive_days?: number | null;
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
export type IntakeState = "pending" | "snoozed" | "declined" | "accepted";
export type Priority = "none" | "low" | "medium" | "high" | "urgent";

/** items.Confirmation: latest confirmation round, any status. */
export interface Confirmation {
  id: string;
  round: number;
  status: string;
  expires_at: string;
  note: string | null;
  /** How many of the current requesters confirmed in this round, of how many. */
  confirmed: number;
  total: number;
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

/** items.RequesterEntry: one of the task's requesters (up to 10); `confirmed` is for the latest round. */
export interface RequesterEntry {
  name: string;
  email: string;
  confirmed: boolean;
  last_email: LastEmail | null;
  /** Server-computed: the round is pending, this person has not confirmed and holds no link for it (their email was skipped by the daily limit). Absent on an older api. */
  needs_link?: boolean;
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
  /** All requesters, first one first, never null. Empty for a name-only (legacy) requester. */
  requesters: RequesterEntry[];
  bug: Bug | null;
  version: number;
  created_at: string;
  updated_at: string;
  // Fase 2 (protocol 3). The api omits each of these when null/empty/zero
  // (ruling F3), and a 1.1 api never sends them: read a missing key as
  // null / [] / 0. An item.updated that clears one carries no key, so the
  // store replaces items whole, never merges over the old one.
  /** YYYY-MM-DD */
  start_date?: string | null;
  /** 0–100 */
  estimate_points?: number | null;
  parent_id?: string | null;
  cycle_id?: string | null;
  module_ids?: string[];
  attachment_count?: number;
  /** The task has a public link ("Publik" on the panel). */
  is_public?: boolean;
  /** null/absent for a board item; "accepted" items are on the board. */
  intake_state?: IntakeState | null;
  /** YYYY-MM-DD */
  intake_snoozed_until?: string | null;
  /** Only set on lookup and archive-page DTOs, never in the board store. */
  archived_at?: string | null;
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
  /** "skipped": a "Kirim ke pemohon" reply whose email the api did not send (daily limit). Absent: sent (F3). */
  requester_email_status?: "skipped";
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

/** notify.Notification. A page notification has item_id, item_key and item_title "" (and the other way round). */
export interface Notification {
  id: string;
  /** Fase 3: what it is about; absent from a Fase 2 api (an item). */
  target?: "item" | "page";
  page_id?: string;
  page_title?: string;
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

export type RelationKind = "blocks" | "relates_to" | "duplicate_of";

/** relations.DTO: from_item_id <kind> to_item_id ("A blocks B"). */
export interface Relation {
  id: string;
  project_id: string;
  kind: RelationKind;
  from_item_id: string;
  to_item_id: string;
  created_at: string;
}

/** cycles.Cycle */
export interface Cycle {
  id: string;
  project_id: string;
  name: string;
  goal: string | null;
  /** YYYY-MM-DD */
  start_date: string;
  /** YYYY-MM-DD */
  end_date: string;
  version: number;
  created_at: string;
}

/** modules.DTO */
export interface Module {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  lead_user_id: string | null;
  /** YYYY-MM-DD */
  start_date: string | null;
  /** YYYY-MM-DD */
  target_date: string | null;
  version: number;
  created_at: string;
}

/**
 * pages.Meta: a page without its content (snapshot, page.* events, REST).
 * `content_rev` and `content_updated_at` can lag in the store: content saves
 * reach it at most once a minute.
 */
export interface PageMeta {
  id: string;
  project_id: string;
  /** null: top level. One level of sub-pages only. */
  parent_id: string | null;
  /** "" is shown as "Tanpa judul". */
  title: string;
  /** Order among the pages with the same parent; computed by the server. */
  sort_key: string;
  version: number;
  content_rev: number;
  has_content: boolean;
  /** It has a public link of its own. Absent from an api before sharing. */
  is_public?: boolean;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
  content_updated_by: string | null;
  content_updated_at: string | null;
}

/** pages.TrashedMeta (GET /api/projects/{id}/pages/trash) */
export interface TrashedPage extends PageMeta {
  deleted_at: string;
  deleted_by: string | null;
}

export type ViewScope = "personal" | "shared";

/** views.Sort (sort is absent when the view has none). */
export interface ViewSort {
  key: string;
  dir: "asc" | "desc";
}

/** views.DTO. Shared views live in the snapshot and the event log; personal ones only behind REST. */
export interface SavedView {
  id: string;
  project_id: string;
  scope: ViewScope;
  owner_user_id: string;
  name: string;
  /** A filter spec (v: 1); typed by the filter module. */
  filter: Json;
  layout: Layout;
  sort?: ViewSort | null;
  version: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

/** attachments.DTO */
export interface Attachment {
  id: string;
  item_id: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  has_preview: boolean;
  uploader_user_id: string;
  created_at: string;
}

/** search.Segment: one piece of a snippet; hit pieces matched the query. */
export interface Segment {
  text: string;
  hit: boolean;
}

/** search.ProjectRef */
export interface SearchProjectRef {
  id: string;
  key: string;
  name: string;
  emoji: string;
}

/** search.Result (GET /api/search). */
export interface SearchResult {
  item: Item;
  project: SearchProjectRef;
  match: "key" | "title" | "description" | "comment";
  /** null for key and title matches. */
  snippet: Segment[] | null;
}

/** projects.Snapshot (GET /projects/{id}/snapshot) */
export interface Snapshot {
  project: Project;
  statuses: Status[];
  labels: Label[];
  members: Member[];
  items: Item[];
  // Fase 2 (protocol 3); absent from a 1.1 api.
  /** Intake requests (pending/snoozed). */
  intake?: Item[];
  /** Relations whose two items are not deleted. */
  relations?: Relation[];
  cycles?: Cycle[];
  modules?: Module[];
  /** Shared views only. */
  views?: SavedView[];
  /** Fase 3 (protocol 4): live pages, metadata only; absent from a Fase 2 api. */
  pages?: PageMeta[];
  seq: number;
  /** events.ProtocolVersion of the api; absent on an api older than protocol 2. */
  protocol?: number;
}

/** GET /api/notifications/unread-count */
export interface UnreadCount {
  unread_count: number;
}

/** apitokens.ProjectRef: a project of a per-project token. `id` is null for one the viewer may not see, always
 *  as "Privat" and possibly several times: never use it as a React key. */
export interface TokenProjectRef {
  id: string | null;
  key: string;
  name: string;
}

/** apitokens.TokenDTO (GET /api/me/tokens). Never the token itself: that is only in the answer that created it. */
export interface TokenDTO {
  id: string;
  name: string;
  /** Its first characters, "pm_AbC123". */
  prefix: string;
  scope: "read" | "write";
  all_projects: boolean;
  /** Empty when `all_projects`, or when every project is gone. */
  projects: TokenProjectRef[];
  created_at: string;
  expires_at: string;
  /** The last valid day in WIB, YYYY-MM-DD. */
  expires_on: string;
  last_used_at: string | null;
  revoked_at: string | null;
  /** user | admin | password | deactivated | restore */
  revoke_reason: string | null;
  active: boolean;
}

/** apitokens.AdminTokenDTO (GET /api/admin/tokens): active tokens only. */
export interface AdminTokenDTO extends TokenDTO {
  user: { id: string; name: string; email: string };
  last_used_ip: string | null;
}
