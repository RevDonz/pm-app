// Trello board export: reading it in the browser and building the import request.
// The server (api/internal/importer/trello) re-validates everything; this only
// drives the wizard.
import type { Member, Status } from "./types";

export const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

export interface TrelloList {
  id: string;
  name: string;
  /** Open (not archived) cards in the list. */
  cardCount: number;
  /** Archived cards in the list. */
  archivedCount: number;
}
export interface TrelloMember {
  id: string;
  fullName: string;
  username: string;
}
export interface TrelloLabel {
  id: string;
  name: string;
  color: string;
}
export interface ParsedTrello {
  name: string;
  /** Open lists only, sorted by pos. Closed lists are never offered for mapping. */
  lists: TrelloList[];
  members: TrelloMember[];
  labels: TrelloLabel[];
  cardCount: number;
  archivedCount: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const objs = (v: unknown) => (Array.isArray(v) ? v.filter(isObj) : []);

export function parseTrelloExport(json: unknown): ParsedTrello | { error: "not_trello" } {
  if (!isObj(json) || !Array.isArray(json.lists) || !Array.isArray(json.cards)) return { error: "not_trello" };
  const cards = objs(json.cards);
  const lists: TrelloList[] = objs(json.lists)
    .filter((l) => l.closed !== true && typeof l.id === "string")
    .map((l) => ({ l, pos: Number(l.pos) || 0 }))
    .sort((a, b) => a.pos - b.pos)
    .map(({ l }) => {
      const inList = cards.filter((c) => c.idList === l.id);
      const archivedCount = inList.filter((c) => c.closed === true).length;
      return { id: l.id as string, name: str(l.name), cardCount: inList.length - archivedCount, archivedCount };
    });
  return {
    name: str(json.name),
    lists,
    members: objs(json.members).map((m) => ({ id: str(m.id), fullName: str(m.fullName), username: str(m.username) })),
    labels: objs(json.labels).map((l) => ({ id: str(l.id), name: str(l.name), color: str(l.color) })),
    cardCount: cards.length,
    archivedCount: cards.filter((c) => c.closed === true).length,
  };
}

const norm = (s: string) => s.trim().toLowerCase();
const normHandle = (s: string) => norm(s).replace(/^@/, "");

/** list id -> status id ("" = Lewati). Same name wins; the rest go to the first To Do status. */
export function defaultListMap(lists: { id: string; name: string }[], statuses: Status[]): Record<string, string> {
  const ordered = [...statuses].sort((a, b) => a.position - b.position);
  const fallback = ordered.find((s) => s.category === "unstarted")?.id ?? "";
  const out: Record<string, string> = {};
  for (const l of lists) out[l.id] = ordered.find((s) => norm(s.name) === norm(l.name))?.id ?? fallback;
  return out;
}

/** Trello member id -> user id or null. Full name against name first, then username against handle. */
export function defaultMemberMap(members: TrelloMember[], users: Member[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const m of members) {
    const byName = m.fullName.trim() ? users.find((u) => norm(u.name) === norm(m.fullName)) : undefined;
    const byHandle = m.username.trim() ? users.find((u) => normHandle(u.handle) === normHandle(m.username)) : undefined;
    out[m.id] = (byName ?? byHandle)?.id ?? null;
  }
  return out;
}

/** What the import will do: cards in unmapped (or closed) lists are skipped, archived ones only when asked for. */
export function summarizeImport(p: ParsedTrello, listMap: Record<string, string>, includeArchived: boolean) {
  let toImport = 0;
  for (const l of p.lists) {
    if (!listMap[l.id]) continue;
    toImport += l.cardCount + (includeArchived ? l.archivedCount : 0);
  }
  return { toImport, skipped: p.cardCount - toImport };
}

export type LabelMode = "create" | "skip";

export interface ImportBody {
  board: unknown;
  list_map: Record<string, string>;
  member_map: Record<string, string | null>;
  label_mode: LabelMode;
  include_archived: boolean;
}

export function buildImportBody(a: {
  board: unknown;
  listMap: Record<string, string>;
  memberMap: Record<string, string | null>;
  labelMode: LabelMode;
  includeArchived: boolean;
}): ImportBody {
  const list_map: Record<string, string> = {};
  for (const [id, status] of Object.entries(a.listMap)) if (status) list_map[id] = status;
  return { board: a.board, list_map, member_map: { ...a.memberMap }, label_mode: a.labelMode, include_archived: a.includeArchived };
}
