// Pure helpers for the inbox page (spec §6.5 "Inbox notifikasi").

import { pagesBase, pageTitle, projectBase } from "@/lib/pages";
import { COMMENTS_HASH } from "@/lib/panelSections";
import type { Notification } from "@/lib/types";

/** The task a notification is about; one about a comment points into the comments. */
export function notificationHref(n: Notification): string {
  const comment = (n.data as { comment_id?: unknown } | null)?.comment_id;
  return `/p/${encodeURIComponent(n.project_key)}?item=${encodeURIComponent(n.item_key)}${typeof comment === "string" ? COMMENTS_HASH : ""}`;
}

/** One Indonesian sentence per notification kind. The excerpt is shown separately. */
export function notificationText(n: Notification): string {
  const who = n.actor_label?.trim() || "Seseorang";
  switch (n.kind) {
    case "assigned":
      return `${who} menugaskan Anda`;
    case "mentioned":
    case "page_mentioned":
      return `${who} menyebut Anda`;
    case "commented":
      return `${who} mengomentari`;
    case "requester_replied":
      return "Pemohon membalas";
    case "status_changed": {
      const to = (n.data as { to?: unknown } | null)?.to;
      return typeof to === "string" && to !== "" ? `${who} memindahkan ke ${to}` : `${who} mengubah status`;
    }
    default:
      return `${who} memperbarui`;
  }
}

export interface NotificationGroup {
  /** `item:${projectKey}/${itemKey}` or `page:${pageId}` */
  id: string;
  target: "item" | "page";
  /** Where its rows lead: the board with the task open, or the page. */
  href: string;
  /** "" for a general page. */
  projectKey: string;
  /** "" for a page. */
  itemKey: string;
  title: string;
  /** Newest first. */
  rows: Notification[];
}

/** Groups a newest-first list by task or page. Groups are ordered by their newest row. */
export function groupByTarget(list: Notification[]): NotificationGroup[] {
  const byId = new Map<string, NotificationGroup>();
  for (const n of list) {
    // Without target: a Fase 2 api, always a task.
    const pageId = n.target === "page" ? n.page_id : undefined;
    const id = pageId ? `page:${pageId}` : `item:${n.project_key}/${n.item_key}`;
    let g = byId.get(id);
    if (!g) {
      const common = { id, projectKey: n.project_key, rows: [] };
      g = pageId
        ? { ...common, target: "page", href: `${pagesBase(n.project_key)}/${encodeURIComponent(pageId)}`, itemKey: "", title: pageTitle({ title: n.page_title ?? "" }) }
        : { ...common, target: "item", href: `${projectBase(n.project_key)}?item=${encodeURIComponent(n.item_key)}`, itemKey: n.item_key, title: n.item_title };
      byId.set(id, g);
    }
    g.rows.push(n);
  }
  return [...byId.values()];
}

/** Puts live notifications that are not in the fetched list yet in front of it (newest first). */
export function mergeLive(list: Notification[], live: Notification[]): Notification[] {
  const have = new Set(list.map((n) => n.id));
  const fresh = live.filter((n) => !have.has(n.id));
  return fresh.length === 0 ? list : [...fresh, ...list];
}

const when = new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : when.format(d);
}
