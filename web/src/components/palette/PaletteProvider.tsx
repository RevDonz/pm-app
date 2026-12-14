"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useMoveItem } from "@/components/board/useMoveItem";
import { pickViewOnPage } from "@/components/views/useSavedViews";
import { DeleteTaskDialog, type DeleteTaskState } from "@/components/item/DeleteTaskDialog";
import { useItemPatch, type FieldName } from "@/components/item/useItemPatch";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { useCreatePage } from "@/components/pages/useCreatePage";
import { pagesBase } from "@/lib/pages";
import { cn } from "@/components/ui/cn";
import { toastBottom } from "@/components/ui/Snackbar";
import { RESYNC_MESSAGE } from "@/lib/api";
import { getSnackbar, subscribeSnackbar } from "@/lib/snackbar";
import { announceArchived, archiveItem } from "@/lib/archive";
import { copyTaskLink } from "@/lib/taskLink";
import { deleteItem } from "@/lib/deleteItem";
import { searchString } from "@/lib/filter";
import { usePersonalViews, viewToSearch } from "@/lib/views";
import { COMMENTS_HASH } from "@/lib/panelSections";
import { INITIAL_PALETTE, paletteKeyAction, paletteReducer, whenFound, type LevelId, type PaletteAction, type PaletteState } from "@/lib/palette";
import { useProjects } from "@/lib/queries";
import { pushRecent, recentKeys, resolveRecent, type RecentEntry } from "@/lib/recentItems";
import { afterTaskPanelCloses, pageQuickAdd, useSingleKeyShortcuts } from "@/lib/shortcuts";
import { fetchLookup, lookupQueryKey, type LookupResult, type ProjectRef } from "@/lib/search";
import { lookupItem } from "@/lib/lookup";
import { useProject } from "@/lib/sync/useProject";
import type { Item, Priority, Project, SavedView, ThemePref } from "@/lib/types";
import { useUpdateMe } from "@/lib/useUpdateMe";
import { useUser } from "@/lib/user-context";
import { layoutOfCommand } from "@/lib/layouts";
import { buildCommands, commandHref, hideShortcutHints, levelOptions, type CommandId, type CommandSpec, type LevelOption } from "./commands";
import { CommandPalette } from "./CommandPalette";

export interface PaletteApi {
  /** Opens the palette; focus comes back to the element focused now when it closes. */
  open(): void;
  /**
   * The "?" overlay (Task 37) registers how to open itself; until then the
   * palette has no "Pintasan keyboard" command. Returns the unregister function.
   */
  registerShortcutsHelp(open: () => void): () => void;
  /**
   * Task 37 (keyboard shortcuts): runs the command `id` when the palette offers
   * it here (a command with a level opens the palette at that level, e.g.
   * "Ubah status ›"); false when it is not available (no open task, a read-only
   * task, not a Fase 2 project…).
   */
  run(id: CommandId): boolean;
  /** The palette offers the command `id` here (run would run it), without running it. */
  offers(id: CommandId): boolean;
  /** The palette is open, or opening: true from the key that opens it, before it is on screen. */
  isOpen(): boolean;
}

const PaletteContext = createContext<PaletteApi | null>(null);

export function usePalette(): PaletteApi {
  const api = useContext(PaletteContext);
  if (!api) throw new Error("usePalette outside PaletteProvider");
  return api;
}

/**
 * Owns the palette: its state, Ctrl+K / ⌘K from anywhere (editors included:
 * a capture listener on window runs before TipTap's own Mod-k link shortcut),
 * and the host that runs its commands. Esc is taken here too while it is open:
 * Radix makes a new dialog the top layer one render after it shows, and until
 * then Esc would close the task panel under the palette.
 */
export function PaletteProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(paletteReducer, INITIAL_PALETTE);
  const opener = useRef<Element | null>(null);
  const isOpen = useRef(false);
  // On every state, not only when `open` flips: opened and closed within one render, it would stay true.
  useEffect(() => {
    isOpen.current = state.open;
  }, [state]);
  const [help, setHelp] = useState<{ open: () => void } | null>(null);
  // Task 37: PaletteView keeps this current with the commands of the page on screen.
  const runner = useRef<Runner | null>(null);

  const api = useMemo<PaletteApi>(
    () => ({
      open() {
        if (isOpen.current) return;
        isOpen.current = true;
        opener.current = document.activeElement;
        dispatch({ type: "open" });
      },
      registerShortcutsHelp(open) {
        const entry = { open };
        setHelp(entry);
        return () => setHelp((cur) => (cur === entry ? null : cur));
      },
      run(id) {
        return runner.current?.run(id) ?? false;
      },
      offers(id) {
        return runner.current?.offers(id) ?? false;
      },
      isOpen: () => isOpen.current,
    }),
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen.current) {
        // During an IME composition Esc belongs to the IME (it cancels the candidate).
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        dispatch({ type: "escape" });
        return;
      }
      const action = paletteKeyAction(e);
      if (!action) return;
      // Also for a held key: the browser's own Ctrl+K and the editor's Mod-k never see it.
      e.preventDefault();
      e.stopPropagation();
      if (action === "swallow") return;
      if (isOpen.current) dispatch({ type: "close" });
      else api.open();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [api]);

  return (
    <PaletteContext.Provider value={api}>
      {children}
      {/* useSearchParams needs a Suspense boundary; the app itself stays outside it. */}
      <Suspense fallback={null}>
        <PaletteRoot state={state} dispatch={dispatch} opener={opener} help={help?.open ?? null} runnerRef={runner} openPalette={api.open} />
      </Suspense>
    </PaletteContext.Provider>
  );
}

/** What PaletteView gives the shortcuts: run a command of the page on screen, or ask whether it has one. */
interface Runner {
  run(id: CommandId): boolean;
  offers(id: CommandId): boolean;
}

interface RootProps {
  state: PaletteState;
  dispatch: (a: PaletteAction) => void;
  opener: RefObject<Element | null>;
  help: (() => void) | null;
  runnerRef: RefObject<Runner | null>;
  openPalette: () => void;
}

/** The project of a /p/KEY… route and whether it is the Task page itself. */
function routeProject(pathname: string): { key: string; taskPage: boolean } | null {
  const m = /^\/p\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return null;
  try {
    return { key: decodeURIComponent(m[1]).toUpperCase(), taskPage: !m[2] || m[2] === "/" };
  } catch {
    return null;
  }
}

function PaletteRoot(props: RootProps) {
  const pathname = usePathname();
  const search = useSearchParams();
  const projects = useProjects();
  const route = routeProject(pathname);
  const project = route ? (projects.data?.find((p) => p.key === route.key) ?? null) : null;
  if (project && route) {
    // The open task panel: ?item= on the board and list, and on the pages that open one too (Intake, cycle and module detail).
    return <ProjectScope key={project.id} {...props} project={project} taskPage={route.taskPage} itemKey={search.get("item")} />;
  }
  return <PaletteView {...props} scope={null} />;
}


/**
 * Focus for a dialog opened by a palette command (a workflow dialog has no
 * trigger to give focus back to): once every dialog other than the task panel
 * and the palette is gone, and focus was left on the page body, the panel
 * heading gets it. Gives up when no dialog shows within 1.5 s.
 */
function focusPanelAfterDialogs() {
  const others = () =>
    [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some((d) => !d.querySelector("[data-panel-heading]") && !d.hasAttribute("data-palette"));
  let seen = others();
  const obs = new MutationObserver(() => {
    const open = others();
    if (open) seen = true;
    else if (seen) {
      obs.disconnect();
      // Radix moves focus on the next tick after the dialog unmounts.
      setTimeout(() => {
        const a = document.activeElement;
        if (!a || a === document.body) document.querySelector<HTMLElement>("[data-panel-heading]")?.focus();
      }, 0);
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => {
    if (!seen) obs.disconnect();
  }, 1_500);
}

/** What a project route adds to the palette. */
interface Scope {
  project: Project;
  taskPage: boolean;
  localItems: readonly Item[];
  statusName: (item: Item) => string | null;
  views: SavedView[];
  /** Commands of the open task (empty without one), ahead of the general ones. */
  commands: (shortcutsHelp: boolean) => CommandSpec[];
  levelOptions: (level: LevelId) => LevelOption[];
  onTaskCommand: (id: CommandId) => void;
  onTaskOption: (level: LevelId, id: string) => void;
  /** "Halaman baru" */
  newPage: () => void;
}

const TASK_COMMANDS: ReadonlySet<CommandId> = new Set(["status", "assign", "assign-me", "priority", "labels", "cycle", "copy-link", "archive", "delete"]);
const CYCLE_FIELD: FieldName = "cycle";
const RECENT_LOOKUP_STALE_MS = 30_000;
const NOTICE_MS = 5_000;
const noSnackbar = () => null;

/**
 * Short feedback of a palette command. Rendered inside the open task panel when there is one (the rest of the
 * page is hidden from screen readers then), with the snackbar's bottom offsets; a snackbar on screen keeps
 * its place and the notice sits above it.
 */
export function PaletteNotice({ text, onDone }: { text: string; onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, NOTICE_MS);
    return () => clearTimeout(t);
  }, [text, onDone]);
  const snackbar = useSyncExternalStore(subscribeSnackbar, getSnackbar, noSnackbar);
  const panel = document.querySelector("[data-panel-heading]")?.closest('[role="dialog"]') ?? document.body;
  return createPortal(
    <p
      role="status"
      data-palette-notice
      className={cn(
        "fixed left-1/2 z-[70] max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-card border border-toast-border bg-toast px-4 py-2 text-sm font-semibold text-white shadow-card",
        toastBottom(snackbar !== null),
      )}
    >
      {text}
    </p>,
    panel,
  );
}

/**
 * The task the palette's commands act on: the store's copy of `itemKey` (board or intake), else a declined
 * request or an archived task of this project that the open panel read through the lookup cache. Read from that cache only, never
 * fetched here: a task that leaves the store optimistically (archive, delete, accept) asks the api nothing more.
 */
export function usePaletteTask(items: Map<string, Item>, intake: Map<string, Item>, itemKey: string | null, projectId: string): Item | null {
  const stored = useMemo(() => {
    if (!itemKey) return null;
    for (const it of items.values()) if (it.key === itemKey) return it;
    // An intake request open on the Intake page (its split view or sheet).
    for (const it of intake.values()) if (it.key === itemKey) return it;
    return null;
  }, [items, intake, itemKey]);
  // An observer that never fetches (enabled: false): it shows what the panel's own lookup put in the cache.
  const cached = useQuery<LookupResult>({
    queryKey: lookupQueryKey(itemKey ?? ""),
    queryFn: ({ signal }) => fetchLookup(itemKey!, signal),
    enabled: false,
  }).data;
  // A declined request (the api still takes PATCH and delete) or an archived task (read-only: its link only).
  const offStore = !stored && cached && cached.project.id === projectId && (cached.item.intake_state === "declined" || !!cached.item.archived_at) ? cached.item : null;
  return stored ?? offStore;
}

/** The palette on a project route: local search, views and the open task's commands, run with the board's own hooks. */
function ProjectScope(props: RootProps & { project: Project; taskPage: boolean; itemKey: string | null }) {
  const { project, itemKey } = props;
  const me = useUser();
  const qc = useQueryClient();
  const st = useProject(project.id);
  const { sync } = st;
  const workflow = useWorkflowDialogs(sync, st.statuses);
  const mover = useMoveItem(project, sync, workflow.interceptor);
  const item = usePaletteTask(st.items, st.intake, itemKey, project.id);
  const patch = useItemPatch(sync, item?.id ?? "");
  const { create: createPage } = useCreatePage({ sync, projectId: project.id, base: commandHref("go-pages", project.key)! });
  const [notice, setNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<DeleteTaskState | null>(null);
  const pathname = usePathname();

  // "Terakhir dibuka": every task whose panel opens, wherever it was opened from.
  const openKey = item?.key;
  useEffect(() => {
    if (openKey) pushRecent(me.id, openKey);
  }, [openKey, me.id]);

  // Personal views are behind REST, in the same cache as the toolbar's views menu (lib/views.ts; refetched on
  // views_changed and on every reconnect). Shared ones are in the store.
  const personal = usePersonalViews(project.id, me.id, st.fase2);
  const views = useMemo(() => [...st.views.values(), ...(personal.data ?? [])].sort((a, b) => a.name.localeCompare(b.name, "id")), [st.views, personal.data]);

  const closePanel = useCallback(() => {
    const q = new URLSearchParams(window.location.search);
    q.delete("item");
    const qs = searchString(q);
    window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
  }, [pathname]);

  // The task as it is now (a change may have landed since this render): the store, else the lookup copy.
  const latest = (): Item | null => {
    if (!item) return null;
    const now = sync.getState();
    return now.items.get(item.id) ?? now.intake.get(item.id) ?? lookupItem(qc, item.id) ?? item;
  };
  const toggleIn = (key: "assignee_ids" | "label_ids", id: string): string[] => {
    const cur = latest()?.[key] ?? [];
    return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  };

  const onTaskOption = (level: LevelId, id: string) => {
    if (!item) return;
    switch (level) {
      case "status":
        if (item.status_id !== id) {
          focusPanelAfterDialogs();
          void mover.move(item.id, id, null);
        }
        return;
      case "assign": {
        const next = toggleIn("assignee_ids", id);
        void patch.save("assignees", { assignee_ids: next }, { assignee_ids: next });
        return;
      }
      case "labels": {
        const next = toggleIn("label_ids", id);
        void patch.save("labels", { label_ids: next }, { label_ids: next });
        return;
      }
      case "priority":
        void patch.save("priority", { priority: id }, { priority: id as Priority });
        return;
      case "cycle": {
        const cycle = id === "none" ? null : id;
        void patch.save(CYCLE_FIELD, { cycle_id: cycle }, { cycle_id: cycle });
        return;
      }
    }
  };

  const archive = async (it: Item) => {
    if (sync.getState().resyncing) return setNotice(RESYNC_MESSAGE);
    // The card leaves the board at once (lib/archive); the panel closes with it.
    const done = archiveItem(sync, it.id);
    closePanel();
    const res = await done;
    if (res.ok) announceArchived(it);
    else setNotice(res.message);
  };

  const onTaskCommand = (id: CommandId) => {
    if (!item) return;
    switch (id) {
      case "assign-me": {
        // Built on the latest assignees, like the A level (a change made a moment ago stays).
        const cur = latest()?.assignee_ids ?? [];
        if (cur.includes(me.id)) setNotice(`${item.key} sudah ditugaskan ke Anda.`);
        else {
          const next = [...cur, me.id];
          void patch.save("assignees", { assignee_ids: next }, { assignee_ids: next });
        }
        return;
      }
      case "copy-link": {
        void copyTaskLink(project.key, item.key).then(setNotice);
        return;
      }
      case "archive":
        void archive(item);
        return;
      case "delete":
        setDeleting({ item, busy: false, error: null });
        return;
    }
  };

  const confirmDelete = async () => {
    if (!deleting || deleting.busy) return;
    setDeleting({ ...deleting, busy: true, error: null });
    const res = await deleteItem(sync, deleting.item.id);
    if (res.ok) {
      setDeleting(null);
      closePanel();
    } else setDeleting((cur) => cur && { ...cur, busy: false, error: res.message });
  };

  const fieldError = Object.values(patch.errors)[0] ?? null;
  const shown = notice ?? mover.error ?? fieldError;
  const clearNotice = useCallback(() => {
    setNotice(null);
    mover.clearError();
    patch.clearError("assignees");
    patch.clearError("labels");
    patch.clearError("priority");
    patch.clearError(CYCLE_FIELD);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the hooks' clear functions are stable
  }, []);

  const statuses = st.statuses;
  // An array, not st.items.values(): read more than once (local search, archive check), and the same array
  // while the store's items are the same, so the palette's local search runs only when they change.
  const localItems = useMemo(() => [...st.items.values()], [st.items]);
  const projectArchived = !!(st.project ?? project).archived_at;
  const scope: Scope = {
    project,
    taskPage: props.taskPage,
    localItems,
    statusName: (it) => (it.project_id === project.id ? (statuses.find((s) => s.id === it.status_id)?.name ?? null) : null),
    views,
    commands: (shortcutsHelp) =>
      buildCommands({
        projectKey: project.key,
        fase2: st.fase2,
        fase3: st.fase3,
        task: item ? { item, statuses, items: localItems, projectArchived } : null,
        shortcutsHelp,
        projectArchived,
      }),
    levelOptions: (level) =>
      levelOptions(level, { item, statuses, members: st.members, labels: st.labels, cycles: st.cycles.values(), meId: me.id, theme: me.theme }),
    onTaskCommand,
    onTaskOption,
    // An open task sheet closes through its own flow first, like for "Buat task baru".
    newPage: () => void afterTaskPanelCloses(() => void createPage(null)),
  };

  return (
    <>
      <PaletteView {...props} scope={scope} />
      {workflow.dialogs}
      <DeleteTaskDialog
        state={deleting}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        onCloseAutoFocus={(e) => {
          // Cancelled: back to the panel. Deleted: the panel closed and gave focus back itself.
          e.preventDefault();
          document.querySelector<HTMLElement>("[data-panel-heading]")?.focus();
        }}
      />
      {shown && <PaletteNotice text={shown} onDone={clearNotice} />}
    </>
  );
}

/** The palette itself with what every route offers: projects, recent tasks, navigation, theme. */
function PaletteView({ state, dispatch, opener, help, scope, runnerRef, openPalette }: RootProps & { scope: Scope | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const me = useUser();
  const qc = useQueryClient();
  const projects = useProjects();
  const updateMe = useUpdateMe();

  // "Terakhir dibuka": resolved again on every opening (a key that answers 404 is dropped).
  const [recent, setRecent] = useState<{ session: number; entries: RecentEntry[] } | null>(null);
  useEffect(() => {
    if (!state.open) return;
    const session = state.session;
    let live = true;
    // 30 s: lookups share a 60/min limit with the panel; access lost is noticed within that.
    const lookup = (k: string) =>
      qc.fetchQuery<LookupResult>({ queryKey: lookupQueryKey(k), queryFn: ({ signal }) => fetchLookup(k, signal), staleTime: RECENT_LOOKUP_STALE_MS, retry: false });
    void resolveRecent(recentKeys(me.id), lookup).then((entries) => {
      if (live) setRecent({ session, entries });
    });
    return () => {
      live = false;
    };
  }, [state.open, state.session, me.id, qc]);

  const projectPath = scope ? `/p/${encodeURIComponent(scope.project.key)}` : null;

  // "Buat task baru" from another page waits (≤ 5 s) for the board's quick add. It stops when the palette
  // goes away or the user goes to a third page meanwhile (neither the page it started on nor the board).
  const waiting = useRef<{ from: string; to: string; cancel: () => void } | null>(null);
  useEffect(() => {
    const w = waiting.current;
    if (w && pathname !== w.from && pathname !== w.to) {
      w.cancel();
      waiting.current = null;
    }
  }, [pathname]);
  useEffect(() => () => waiting.current?.cancel(), []);

  const onOpenTask = (it: Item, project: ProjectRef, inComments = false) => {
    const hash = inComments ? COMMENTS_HASH : "";
    pushRecent(me.id, it.key);
    const path = `/p/${encodeURIComponent(project.key)}`;
    if (pathname === path) {
      // Like a card click: keep the filter in the URL, no server round trip.
      const q = new URLSearchParams(window.location.search);
      q.set("item", it.key);
      window.history.pushState(null, "", `${path}?${searchString(q)}${hash}`);
    } else router.push(`${path}?item=${encodeURIComponent(it.key)}${hash}`);
  };

  const newTask = () => {
    const focusQuickAdd = () => {
      // The board's own N handler picks the right column; then make sure a quick add has focus.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true }));
      if (!(document.activeElement instanceof HTMLInputElement)) pageQuickAdd()?.focus();
    };
    if (!projectPath) return;
    // An open task sheet closes through its own flow first (unsaved text still asks; "Lanjut menyunting" stops here).
    afterTaskPanelCloses(() => {
      waiting.current?.cancel();
      waiting.current = null;
      if (window.location.pathname !== projectPath) {
        const from = window.location.pathname;
        router.push(projectPath);
        let found = false;
        const cancel = whenFound(
          () => pageQuickAdd(),
          () => {
            found = true;
            waiting.current = null;
            setTimeout(focusQuickAdd, 0);
          },
        );
        if (!found) waiting.current = { from, to: projectPath, cancel };
      } else focusQuickAdd();
    });
  };

  const onCommand = (id: CommandId) => {
    if (scope && TASK_COMMANDS.has(id)) return scope.onTaskCommand(id);
    switch (id) {
      case "new-task":
        return newTask();
      case "new-page":
        return scope?.newPage();
      case "shortcuts":
        return help?.();
    }
    const layout = layoutOfCommand(id);
    if (layout && projectPath && pathname === projectPath) {
      // Same page: switch the layout in place and keep the filter (like the layout switcher).
      const q = new URLSearchParams(window.location.search);
      q.set("view", layout);
      window.history.replaceState(null, "", `${projectPath}?${searchString(q)}`);
      return;
    }
    const href = commandHref(id, scope?.project.key ?? "");
    if (href) router.push(href);
  };

  const onOption = (level: LevelId, id: string) => {
    if (level === "theme") updateMe.mutate({ theme: id as ThemePref });
    else scope?.onTaskOption(level, id);
  };

  const commands = scope ? scope.commands(help !== null) : buildCommands({ projectKey: null, fase2: false, fase3: false, task: null, shortcutsHelp: help !== null });
  const [oneKey] = useSingleKeyShortcuts();
  const meTheme = me.theme;

  // Task 37: a shortcut runs a command exactly as choosing it here would.
  const latest = useRef({ commands, onCommand });
  useEffect(() => {
    latest.current = { commands, onCommand };
  });
  useEffect(() => {
    const run = (id: CommandId) => {
      const c = latest.current.commands.find((x) => x.id === id);
      if (!c) return false;
      if (c.level) {
        openPalette();
        dispatch({ type: "push", level: c.level });
      } else latest.current.onCommand(id);
      return true;
    };
    const runner: Runner = { run, offers: (id) => latest.current.commands.some((x) => x.id === id) };
    runnerRef.current = runner;
    return () => {
      if (runnerRef.current === runner) runnerRef.current = null;
    };
  }, [runnerRef, openPalette, dispatch]);

  return (
    <CommandPalette
      state={state}
      dispatch={dispatch}
      opener={opener}
      localItems={scope?.localItems ?? []}
      currentProject={scope ? { id: scope.project.id, key: scope.project.key, name: scope.project.name, emoji: scope.project.emoji } : null}
      statusName={scope?.statusName ?? (() => null)}
      projects={projects.data ?? []}
      views={scope?.views ?? []}
      commands={oneKey ? commands : hideShortcutHints(commands)}
      levelOptions={(level) =>
        scope ? scope.levelOptions(level) : levelOptions(level, { item: null, statuses: [], members: [], labels: [], cycles: [], meId: me.id, theme: meTheme })
      }
      recent={recent && recent.session === state.session ? recent.entries : null}
      onOpenTask={onOpenTask}
      onOpenPage={(hit) => {
        const href = `${pagesBase(hit.project.key)}/${encodeURIComponent(hit.page.id)}`;
        if (href !== pathname) router.push(href);
        else if (opener.current instanceof HTMLElement) opener.current.focus(); // it is on screen: back to where they were
      }}
      onOpenProject={(p) => router.push(`/p/${encodeURIComponent(p.key)}`)}
      onOpenView={(v) => {
        // On the project page: its own pick (like the views menu); from another page of the project, navigate there.
        if (!scope || pickViewOnPage(scope.project.id, v)) return;
        router.push(`/p/${encodeURIComponent(scope.project.key)}?${searchString(viewToSearch(v, new URLSearchParams()))}`);
      }}
      onCommand={onCommand}
      onOption={onOption}
    />
  );
}
