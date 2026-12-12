"use client";

import { isEnabledLayout, type EnabledLayout } from "@/lib/layouts";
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
  layoutOf,
  shownLayout,
  MAX_VIEW_FILTER_BYTES,
  MAX_VIEWS,
  patchView,
  personalViewsKey,
  pruneRecent,
  resolveActiveView,
  sanitizeForSave,
  sortFromSearch,
  SV_PARAM,
  usePersonalViews,
  VIEW_DELETED_NOTICE,
  VIEW_NOT_FOUND_NOTICE,
  viewSpecForSave,
  viewToSearch,
  withUrlLessFields,
  type ViewInput,
} from "@/lib/views";

export interface SavedViewsSource {
  projectId: string;
  /** The signed-in user: personal views are cached per user. */
  meId: string;
  /** The layout a URL without `view=` shows (Daftar on phones, Papan above). */
  defaultLayout: EnabledLayout;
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

// The project page registers its pick here, so the palette applies a view the same way as the views menu
// (history API, no server round trip, the "view deleted" notice cleared). One project page at a time.
const pickers = new Map<string, (v: SavedView) => void>();

/** Applies `v` through the open project page's own pick; false when that page is not on screen. */
export function pickViewOnPage(projectId: string, v: SavedView): boolean {
  const pick = pickers.get(projectId);
  if (!pick) return false;
  pick(v);
  return true;
}

/**
 * The saved views of the project on screen and what the toolbar does with
 * them: pick one (its filter, layout and sort go into the URL with sv=<id>),
 * "Semua task", save the current filter as a view, save changes, revert,
 * rename, share a personal view as a shared copy, delete. A view in use that
 * disappears (deleted by someone else, or in another tab) falls back to
 * "Semua task" with "Tampilan ini sudah dihapus."; an sv= id never resolved
 * here (a stale link) falls back with "Tampilan tidak ditemukan." after one
 * refetch of the personal views. Deleting the view in use yourself falls
 * back without a notice.
 */
export function useSavedViews(src: SavedViewsSource) {
  const { projectId, meId, defaultLayout, archived, fase2, shared: sharedMap, searchKey, pathname } = src;
  const qc = useQueryClient();
  const personalKey = personalViewsKey(projectId, meId);
  const personalQuery = usePersonalViews(projectId, meId, fase2);
  // Answers of this tab's own requests: newer than the store until the echo (shared) or the refetch (personal)
  // holds them. Then they are dropped: from there on, absence from the source means deleted.
  const [recent, setRecent] = useState<SavedView[]>([]);
  const caughtUp = pruneRecent(recent, sharedMap.values(), personalQuery.data);
  if (caughtUp.length !== recent.length) setRecent(caughtUp);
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
  const { view: active, missing: absent } = resolveActiveView(svId, sharedAll, personal, personalQuery.isSuccess);
  const modified = active ? isViewModified(active, params, defaultLayout) : false;

  // Ids resolved in this session: one of them gone was deleted; any other id is "not found".
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  if (active && !seen.has(active.id)) setSeen((s) => new Set(s).add(active.id));
  // An id never resolved may be a personal view made a moment ago in another tab: refetch once before giving up.
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const unknownId = absent && fase2 && svId !== null && !seen.has(svId) ? svId : null;
  useEffect(() => {
    if (!unknownId || checkedFor === unknownId) return;
    let live = true;
    void qc.refetchQueries({ queryKey: personalViewsKey(projectId, meId), exact: true }).finally(() => {
      if (live) setCheckedFor(unknownId);
    });
    return () => {
      live = false;
    };
  }, [unknownId, checkedFor, qc, projectId, meId]);
  const missing = absent && fase2 && svId !== null && (seen.has(svId) || checkedFor === svId);

  // The view in use is gone: back to "Semua task", once, with the notice (none when this user deleted it).
  const [fellBackFrom, setFellBackFrom] = useState<string | null>(null);
  if (missing && svId && fellBackFrom !== svId) {
    setFellBackFrom(svId);
    if (!removed.has(svId)) setNotice(seen.has(svId) ? VIEW_DELETED_NOTICE : VIEW_NOT_FOUND_NOTICE);
  }
  useEffect(() => {
    if (missing) writeUrl(pathname, allTasksSearch(new URLSearchParams(window.location.search)), false);
  }, [missing, pathname]);

  const current = () => new URLSearchParams(window.location.search);
  const remember = (v: SavedView) => setRecent((r) => [...r.filter((x) => x.id !== v.id), v]);
  const refreshPersonal = () => void qc.invalidateQueries({ queryKey: personalKey });

  const pick = useCallback(
    (v: SavedView | null) => {
      setNotice(null);
      const cur = new URLSearchParams(window.location.search);
      writeUrl(pathname, v ? viewToSearch(v, cur) : allTasksSearch(cur), true);
    },
    [pathname],
  );
  useEffect(() => {
    const own = (v: SavedView) => pick(v);
    pickers.set(projectId, own);
    return () => {
      if (pickers.get(projectId) === own) pickers.delete(projectId);
    };
  }, [projectId, pick]);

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

  /**
   * The current URL as a view body (sanitized filter, layout, sort), and how many filter values were left out.
   * The fields the URL cannot carry (intake_states) come from the view in use, so saving it keeps them.
   */
  const draft = useCallback(() => {
    const cur = current();
    const { spec, dropped } = sanitizeForSave(withUrlLessFields(filterFromSearch(cur), active), known);
    return { filter: spec, layout: shownLayout(cur, defaultLayout), sort: sortFromSearch(cur), dropped, tooBig: filterBytes(spec) > MAX_VIEW_FILTER_BYTES };
  }, [known, active, defaultLayout]);

  /** `v` as a view body, for its shared copy ("Bagikan ke tim"). */
  const draftOf = useCallback(
    (v: SavedView) => {
      const { spec, dropped } = sanitizeForSave(viewSpecForSave(v), known);
      return { filter: spec, layout: v.layout, sort: v.sort ?? null, dropped, tooBig: filterBytes(spec) > MAX_VIEW_FILTER_BYTES };
    },
    [known],
  );

  /** POST a new view from the current URL (or from `from`, for "Bagikan ke tim"); it becomes the view in use. */
  const create = useCallback(
    async (name: string, scope: "personal" | "shared", from?: SavedView): Promise<SavedView> => {
      const d = from ? draftOf(from) : draft();
      const body: ViewInput = { name, scope, filter: d.filter, layout: d.layout, sort: d.sort };
      const v = await createView(projectId, body);
      remember(v);
      if (v.scope === "personal") refreshPersonal();
      setNotice(null);
      writeUrl(pathname, viewToSearch(v, current()), true);
      return v;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, draft, draftOf, pathname],
  );

  const saveChanges = useCallback(async () => {
    if (!active) return;
    const d = draft();
    // The URL asks for a layout this build does not have yet: the page shows a fallback nobody picked, so the
    // view keeps its own layout.
    const layout = isEnabledLayout(layoutOf(current(), defaultLayout)) ? d.layout : active.layout;
    const v = await patchView(active.id, { filter: d.filter, layout, sort: d.sort });
    remember(v);
    if (v.scope === "personal") refreshPersonal();
    // The URL now matches the saved view (ids the project no longer knows were left out of it).
    writeUrl(pathname, viewToSearch(v, current()), false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, draft, pathname, defaultLayout]);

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
    [projectId, meId],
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
    [projectId, meId, pathname],
  );

  return {
    fase2,
    shared: sharedAll,
    personal,
    // "Coba lagi" after an error refetches: "Memuat…" again until it answers.
    personalLoading: fase2 && (personalQuery.isPending || (personalQuery.isError && personalQuery.isFetching)),
    personalError: personalQuery.isError && !personalQuery.isFetching,
    retryPersonal: () => void personalQuery.refetch(),
    active,
    modified,
    notice,
    dismissNotice: () => setNotice(null),
    canWriteShared: !archived,
    sharedFull: sharedAll.length >= MAX_VIEWS,
    personalFull: personal.length >= MAX_VIEWS,
    pick,
    draft,
    draftOf,
    create,
    saveChanges,
    revert,
    rename,
    remove,
  };
}

export type SavedViews = ReturnType<typeof useSavedViews>;
