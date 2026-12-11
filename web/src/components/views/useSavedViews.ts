"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError } from "@/lib/api";
import { filterFromSearch, searchString } from "@/lib/filter";
import type { Cycle, Label, Member, Module, SavedView, Status } from "@/lib/types";
import {
  allTasksSearch,
  createView,
  deleteView,
  filterBytes,
  isViewModified,
  MAX_VIEW_FILTER_BYTES,
  MAX_VIEWS,
  patchView,
  personalViewsKey,
  resolveActiveView,
  sanitizeForSave,
  sortFromSearch,
  SV_PARAM,
  usePersonalViews,
  VIEW_DELETED_NOTICE,
  viewToSearch,
  type ViewInput,
} from "@/lib/views";

export interface SavedViewsSource {
  projectId: string;
  /** The project is archived: shared views are read-only (409 project_archived), personal ones stay writable. */
  archived: boolean;
  /** The api speaks protocol 3 (saved views exist). */
  fase2: boolean;
  /** Shared views from the store. */
  shared: Map<string, SavedView>;
  /** The URL's search string (useSearchParams().toString()). */
  searchKey: string;
  pathname: string;
  members: Member[];
  labels: Label[];
  statuses: Status[];
  cycles: Cycle[];
  modules: Module[];
}

/** What a failed view request says (the api's Indonesian message, or a fallback). */
export function viewErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 0) return "Tidak bisa terhubung. Periksa koneksi Anda, lalu coba lagi.";
    if (err.message) return err.message;
  }
  return "Tampilan tidak bisa disimpan. Coba lagi.";
}

const byName = (a: SavedView, b: SavedView) => a.name.localeCompare(b.name, "id");

function writeUrl(pathname: string, params: URLSearchParams, push: boolean) {
  const qs = searchString(params);
  const url = qs ? `${pathname}?${qs}` : pathname;
  if (push) window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

/**
 * The saved views of the project on screen and what the toolbar does with
 * them: pick one (its filter, layout and sort go into the URL with sv=<id>),
 * "Semua task", save the current filter as a view, save changes, revert,
 * rename, share a personal view as a shared copy, delete. A view in use that
 * disappears (deleted by someone else, or in another tab) falls back to
 * "Semua task" with "Tampilan ini sudah dihapus.".
 */
export function useSavedViews(src: SavedViewsSource) {
  const { projectId, archived, fase2, shared: sharedMap, searchKey, pathname } = src;
  const qc = useQueryClient();
  const personalQuery = usePersonalViews(projectId, fase2);
  // Answers of this tab's own requests: newer than the store until the echo (shared) or the refetch (personal) arrives.
  const [recent, setRecent] = useState<SavedView[]>([]);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);

  const shared = useMemo(() => [...sharedMap.values()].filter((v) => !removed.has(v.id)).sort(byName), [sharedMap, removed]);
  const personal = useMemo(() => {
    const list = (personalQuery.data ?? []).filter((v) => !removed.has(v.id));
    // A view this tab just created shows at once, before the refetch.
    for (const r of recent) if (r.scope === "personal" && !list.some((v) => v.id === r.id) && !removed.has(r.id)) list.push(r);
    return list.map((v) => recent.find((r) => r.id === v.id && r.version > v.version) ?? v).sort(byName);
  }, [personalQuery.data, recent, removed]);
  const sharedAll = useMemo(() => {
    const list = [...shared];
    for (const r of recent) if (r.scope === "shared" && !list.some((v) => v.id === r.id) && !removed.has(r.id)) list.push(r);
    return list.map((v) => recent.find((r) => r.id === v.id && r.version > v.version) ?? v).sort(byName);
  }, [shared, recent, removed]);

  const params = useMemo(() => new URLSearchParams(searchKey), [searchKey]);
  const svId = params.get(SV_PARAM);
  const { view: active, missing } = resolveActiveView(svId, sharedAll, personal, personalQuery.isSuccess);
  const modified = active ? isViewModified(active, params) : false;

  // The view in use is gone: back to "Semua task", once, with the notice.
  const [fellBackFrom, setFellBackFrom] = useState<string | null>(null);
  if (missing && fase2 && svId && fellBackFrom !== svId) {
    setFellBackFrom(svId);
    setNotice(VIEW_DELETED_NOTICE);
  }
  useEffect(() => {
    if (missing && fase2) writeUrl(pathname, allTasksSearch(new URLSearchParams(window.location.search)), false);
  }, [missing, fase2, pathname]);

  const current = () => new URLSearchParams(window.location.search);
  const remember = (v: SavedView) => setRecent((r) => [...r.filter((x) => x.id !== v.id), v]);
  const refreshPersonal = () => void qc.invalidateQueries({ queryKey: personalViewsKey(projectId) });

  const pick = useCallback(
    (v: SavedView | null) => {
      setNotice(null);
      const cur = new URLSearchParams(window.location.search);
      writeUrl(pathname, v ? viewToSearch(v, cur) : allTasksSearch(cur), true);
    },
    [pathname],
  );

  const known = useMemo(
    () => ({
      members: new Set(src.members.map((m) => m.id)),
      labels: new Set(src.labels.map((l) => l.id)),
      statuses: new Set(src.statuses.map((s) => s.id)),
      cycles: new Set(src.cycles.map((c) => c.id)),
      modules: new Set(src.modules.map((m) => m.id)),
    }),
    [src.members, src.labels, src.statuses, src.cycles, src.modules],
  );

  /** The current URL as a view body (sanitized filter, layout, sort), and how many filter values were left out. */
  const draft = useCallback(() => {
    const cur = current();
    const { spec, dropped } = sanitizeForSave(filterFromSearch(cur), known);
    const layout: "board" | "list" = cur.get("view") === "list" || (cur.get("view") !== "board" && window.matchMedia?.("(max-width: 767px)").matches) ? "list" : "board";
    return { filter: spec, layout, sort: sortFromSearch(cur), dropped, tooBig: filterBytes(spec) > MAX_VIEW_FILTER_BYTES };
  }, [known]);

  /** POST a new view from the current URL (or from `from`, for "Bagikan ke tim"); it becomes the view in use. */
  const create = useCallback(
    async (name: string, scope: "personal" | "shared", from?: SavedView): Promise<SavedView> => {
      const body: ViewInput = from
        ? { name, scope, filter: sanitizeForSave(normalizeView(from), known).spec, layout: from.layout, sort: from.sort ?? null }
        : (() => {
            const d = draft();
            return { name, scope, filter: d.filter, layout: d.layout, sort: d.sort };
          })();
      const v = await createView(projectId, body);
      remember(v);
      if (v.scope === "personal") refreshPersonal();
      setNotice(null);
      writeUrl(pathname, viewToSearch(v, current()), true);
      return v;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, known, draft, pathname],
  );

  const saveChanges = useCallback(async () => {
    if (!active) return;
    const d = draft();
    const v = await patchView(active.id, { filter: d.filter, layout: d.layout, sort: d.sort });
    remember(v);
    if (v.scope === "personal") refreshPersonal();
    // The URL now matches the saved view (ids the project no longer knows were left out of it).
    writeUrl(pathname, viewToSearch(v, current()), false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, draft, pathname]);

  const revert = useCallback(() => {
    if (active) writeUrl(pathname, viewToSearch(active, current()), false);
  }, [active, pathname]);

  const rename = useCallback(
    async (v: SavedView, name: string) => {
      const out = await patchView(v.id, { name });
      remember(out);
      if (out.scope === "personal") refreshPersonal();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId],
  );

  const remove = useCallback(
    async (v: SavedView) => {
      await deleteView(v.id);
      setRemoved((s) => new Set(s).add(v.id));
      setRecent((r) => r.filter((x) => x.id !== v.id));
      if (v.scope === "personal") refreshPersonal();
      // Deleting the view in use: "Semua task", without the notice (it was this user's own act).
      const cur = current();
      if (cur.get(SV_PARAM) === v.id) writeUrl(pathname, allTasksSearch(cur), false);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, pathname],
  );

  return {
    fase2,
    shared: sharedAll,
    personal,
    personalLoading: personalQuery.isPending && fase2,
    personalError: personalQuery.isError,
    active,
    modified,
    notice,
    dismissNotice: () => setNotice(null),
    canWriteShared: !archived,
    sharedFull: sharedAll.length >= MAX_VIEWS,
    personalFull: personal.length >= MAX_VIEWS,
    pick,
    draft,
    create,
    saveChanges,
    revert,
    rename,
    remove,
  };
}

export type SavedViews = ReturnType<typeof useSavedViews>;

function normalizeView(v: SavedView) {
  return filterFromSearch(viewToSearch(v, new URLSearchParams()));
}
