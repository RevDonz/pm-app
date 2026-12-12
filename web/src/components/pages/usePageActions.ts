"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorText, newMutationId } from "@/lib/api";
import { focusMain } from "@/lib/focusMain";
import { createPage, deletePage, dropPosition, pageTitle, pageTrashKey, patchPage, setNewPage, siblingsOf } from "@/lib/pages";
import { between } from "@/lib/rank";
import { showSnackbar } from "@/lib/snackbar";
import { patchPage as pagePatch, removePage, type ProjectSync } from "@/lib/sync/ProjectSync";
import type { PageMeta } from "@/lib/types";
import { usePageRestore } from "./usePageRestore";

const RESYNCING = "Halaman sedang disinkronkan, coba lagi.";
const CREATE_FAILED = "Halaman tidak bisa dibuat. Coba lagi.";
const MOVE_FAILED = (p: PageMeta) => `"${pageTitle(p)}" tidak bisa dipindah. Coba lagi.`;
const DELETE_FAILED = (p: PageMeta) => `"${pageTitle(p)}" tidak bisa dihapus. Coba lagi.`;

/** The ⋯ of a page's row. */
export const menuSelector = (id: string) => `[data-page-menu="${id}"]`;
export const ANY_NEW_BUTTON = "[data-new-page]";

/** After the list has rendered: focus the first of these that is on screen, else the main region; never nowhere. */
export function focusPageSoon(...selectors: string[]): void {
  requestAnimationFrame(() => {
    for (const s of selectors) {
      const el = document.querySelector<HTMLElement>(s);
      if (!el) continue;
      el.focus();
      if (document.activeElement === el) return;
    }
    focusMain();
  });
}

/** After a page came back: what held the focus may have gone with the old list (Halaman baru of the empty one). */
function focusIfNowhere(id: string): void {
  requestAnimationFrame(() => {
    if (!document.activeElement || document.activeElement === document.body) focusPageSoon(menuSelector(id));
  });
}

/** A sort key between two siblings for the optimistic order; null when their keys leave no room (the answer brings the real one). */
function keyBetween(prev: PageMeta | undefined, next: PageMeta | undefined): string | null {
  try {
    return between(prev?.sort_key, next?.sort_key);
  } catch {
    return null;
  }
}

/**
 * Every write of the page list, on the store's optimistic layer: one mutation
 * id per action, confirmed with the answered page (version-guarded) or rolled
 * back with a snackbar. The functions are stable and read the store when they
 * run, so rows can hold them without re-rendering. Moves are sent one after
 * the other: two quick presses of Turunkan must reach the api in that order.
 */
export function usePageActions({ sync, projectId, base, openId, onShow }: { sync: ProjectSync; projectId: string; base: string; openId: string | null; onShow: (parentId: string) => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const busy = useRef(false);
  const deleting = useRef(new Set<string>());
  const moves = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef({ openId, onShow, router, alive: true });
  useEffect(() => {
    Object.assign(latest.current, { openId, onShow, router });
  });
  useEffect(() => {
    const l = latest.current;
    l.alive = true;
    return () => {
      l.alive = false;
    };
  }, []);

  const live = useCallback(() => {
    if (!sync.getState().resyncing) return true;
    showSnackbar({ text: RESYNCING });
    return false;
  }, [sync]);

  const create = useCallback(
    async (parent: PageMeta | null) => {
      if (busy.current || !live()) return;
      busy.current = true;
      setCreating(true);
      const cmid = newMutationId();
      const from = window.location.pathname;
      try {
        const page = await createPage(projectId, parent ? { title: "", parent_id: parent.id } : { title: "" }, cmid);
        sync.confirm(cmid, { page });
        if (parent) latest.current.onShow(parent.id);
        // Only when they are still where they asked for it.
        if (!latest.current.alive || window.location.pathname !== from) return;
        setNewPage(page.id);
        latest.current.router.push(`${base}/${page.id}`);
      } catch (err) {
        showSnackbar({ text: apiErrorText(err, CREATE_FAILED) });
      } finally {
        busy.current = false;
        setCreating(false);
      }
    },
    [base, live, projectId, sync],
  );

  /** Shows `fields` at once and sends `body` after the moves before it. */
  const move = useCallback(
    (page: PageMeta, fields: Partial<PageMeta>, body: Parameters<typeof patchPage>[1]) => {
      const cmid = newMutationId();
      sync.applyOptimistic(cmid, pagePatch(page.id, fields));
      moves.current = moves.current.then(async () => {
        try {
          sync.confirm(cmid, { page: await patchPage(page.id, body, cmid) });
        } catch (err) {
          sync.rollback(cmid);
          setAnnouncement("");
          showSnackbar({ text: apiErrorText(err, MOVE_FAILED(page)), focusFallback: menuSelector(page.id) });
        }
      });
    },
    [sync],
  );

  const moveTo = useCallback(
    (id: string, to: number) => {
      if (!live()) return;
      const page = sync.getState().pages.get(id);
      if (!page) return;
      const siblings = siblingsOf(sync.getState().pages.values(), page.parent_id);
      const at = siblings.findIndex((p) => p.id === id);
      if (to < 0 || to >= siblings.length || to === at) return;
      const others = siblings.filter((p) => p.id !== id);
      const key = keyBetween(others[to - 1], others[to]);
      move(page, key === null ? {} : { sort_key: key }, dropPosition(siblings, id, to));
      setAnnouncement(`${pageTitle(page)} sekarang di posisi ${to + 1} dari ${siblings.length}.`);
    },
    [live, move, sync],
  );

  const shift = useCallback(
    (page: PageMeta, dir: -1 | 1) => {
      const cur = sync.getState().pages.get(page.id);
      if (!cur) return;
      moveTo(page.id, siblingsOf(sync.getState().pages.values(), cur.parent_id).findIndex((p) => p.id === page.id) + dir);
    },
    [moveTo, sync],
  );

  const reorder = useCallback(
    (id: string, overId: string) => {
      const pages = sync.getState().pages;
      const page = pages.get(id);
      // Someone may have moved either of them while it was dragged.
      if (page && pages.get(overId)?.parent_id === page.parent_id) moveTo(id, siblingsOf(pages.values(), page.parent_id).findIndex((p) => p.id === overId));
    },
    [moveTo, sync],
  );

  const changeParent = useCallback(
    (page: PageMeta, parentId: string | null) => {
      if (!live()) return;
      const pages = sync.getState().pages;
      if (!pages.has(page.id)) return;
      const last = siblingsOf(pages.values(), parentId).at(-1);
      const key = keyBetween(last, undefined);
      if (parentId) latest.current.onShow(parentId);
      move(page, { parent_id: parentId, ...(key !== null && { sort_key: key }) }, { parent_id: parentId });
      const parent = parentId ? pages.get(parentId) : undefined;
      setAnnouncement(parent ? `${pageTitle(page)} dipindah ke ${pageTitle(parent)}.` : `${pageTitle(page)} dipindah ke tingkat atas.`);
    },
    [live, move, sync],
  );

  const restorePage = usePageRestore(sync, projectId);
  const restore = useCallback(
    async (page: PageMeta) => {
      const result = await restorePage(page, { say: false, focusFallback: menuSelector(page.id) });
      if (result === "restored") focusIfNowhere(page.id);
    },
    [restorePage],
  );

  /** `focusBack`: what keeps the focus while the open page waits for the api (default: the ⋯ of its row). */
  const remove = useCallback(
    async (page: PageMeta, focusBack = menuSelector(page.id)) => {
      if (deleting.current.has(page.id) || !live()) return focusPageSoon(focusBack);
      deleting.current.add(page.id);
      const pages = sync.getState().pages;
      const gone = new Set([page.id, ...siblingsOf(pages.values(), page.id).map((p) => p.id)]);
      // The focus goes to the row that takes its place, or the one before it.
      const rows = [...document.querySelectorAll<HTMLElement>("[data-page-row]")].map((r) => r.dataset.pageRow!);
      const at = rows.indexOf(page.id);
      const next = rows.slice(at + 1).find((id) => !gone.has(id)) ?? rows.slice(0, Math.max(at, 0)).at(-1);
      const focusNext = () => focusPageSoon(...(next ? [menuSelector(next)] : []), ANY_NEW_BUTTON);
      const isOpen = () => latest.current.openId !== null && gone.has(latest.current.openId);
      // The open page stays until the api agrees: a refusal must leave the user on it, as it was.
      const waits = isOpen();
      const cmid = newMutationId();
      if (!waits) {
        sync.applyOptimistic(cmid, removePage(page.id));
        focusNext();
      } else {
        focusPageSoon(focusBack);
      }
      try {
        await moves.current; // a move still on its way must not reach the api after the delete
        const version = sync.pageVersion(page.id);
        await deletePage(page.id, cmid);
        const leave = latest.current.alive && isOpen(); // not when they opened another page or left the tab meanwhile
        sync.confirm(cmid, { removedPage: { id: page.id, version } });
        void qc.invalidateQueries({ queryKey: pageTrashKey(projectId) }); // Sampah (n), also when no event comes
        if (leave) {
          latest.current.router.push(base);
          focusNext();
        }
        showSnackbar({
          text: `"${pageTitle(page)}" dipindah ke Sampah.`,
          action: { label: "Urungkan", run: () => void restore(page) },
          focusFallback: next ? menuSelector(next) : ANY_NEW_BUTTON,
        });
      } catch (err) {
        sync.rollback(cmid);
        showSnackbar({ text: apiErrorText(err, DELETE_FAILED(page)), focusFallback: focusBack });
        focusIfNowhere(page.id);
      } finally {
        deleting.current.delete(page.id);
      }
    },
    [base, live, projectId, qc, restore, sync],
  );

  return useMemo(
    () => ({ create, creating, announcement, shift, reorder, changeParent, remove }),
    [create, creating, announcement, shift, reorder, changeParent, remove],
  );
}
