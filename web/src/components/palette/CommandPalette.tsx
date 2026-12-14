"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, CornerDownLeft, FileText, RotateCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  breadcrumb,
  highlight,
  LEVEL_PLACEHOLDER,
  LEVEL_TITLE,
  LIVE_DELAY_MS,
  SEARCH_DEBOUNCE_MS,
  liveText,
  localTaskMatches,
  mergeTaskResults,
  noMatchText,
  parseQuery,
  searchErrorText,
  textMatches,
  type LevelId,
  type PaletteAction,
  type PaletteState,
  type TaskRow,
} from "@/lib/palette";
import type { RecentEntry } from "@/lib/recentItems";
import { pageTitle } from "@/lib/pages";
import { MAX_QUERY_CHARS, SEARCH_LIMIT, searchItems, type PageSearchHit, type ProjectRef, type SearchScope } from "@/lib/search";
import { TYPE_NAME } from "@/lib/board";
import type { Item, ItemType, Project, SavedView, SearchResult, Segment } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import { keysText, type CommandId, type CommandSpec, type LevelOption } from "./commands";

export { LIVE_DELAY_MS, SEARCH_DEBOUNCE_MS };
/** A search answer is reused for this long (backspacing, reopening): fewer requests against the rate limit. */
const SEARCH_STALE_MS = 30_000;
/** How long the palette waits for an opened task's panel before giving up on focusing it. */
const PANEL_WAIT_MS = 10_000;

/** Where focus goes when the palette closes. */
type FocusIntent = { kind: "opener" } | { kind: "task"; key: string } | { kind: "panel" } | { kind: "none" };

export interface CommandPaletteProps {
  state: PaletteState;
  dispatch: (a: PaletteAction) => void;
  /** The element focused when the palette opened. */
  opener: RefObject<Element | null>;
  /**
   * Items of the project on screen: searched locally at once (key or title).
   * Read again for every query, so never a one-shot iterator; keep its identity
   * while the store's items are the same (the search runs again when it changes).
   */
  localItems: Iterable<Item>;
  /** The project on screen, for local rows. */
  currentProject: ProjectRef | null;
  /** A status name when the item's project is the one on screen, else null. */
  statusName: (item: Item) => string | null;
  projects: Project[];
  /** Saved views of the project on screen. */
  views: SavedView[];
  /** The commands of this context (commands.ts buildCommands). */
  commands: CommandSpec[];
  levelOptions: (level: LevelId) => LevelOption[];
  /** "Terakhir dibuka", resolved; null while resolving. */
  recent: RecentEntry[] | null;
  /** `inComments`: the hit is in a comment, so the panel should show that section. */
  onOpenTask: (item: Item, project: ProjectRef, inComments?: boolean) => void;
  onOpenPage: (hit: PageSearchHit) => void;
  onOpenProject: (p: Project) => void;
  onOpenView: (v: SavedView) => void;
  onCommand: (id: CommandId) => void;
  onOption: (level: LevelId, id: string) => void;
}

const TYPE_EMOJI: Record<ItemType, string> = { task: "📋", bug: "🐞", feature: "✨" };

/** After `ms` of the same value; the first value immediately. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** Commands focus the open panel; navigation leaves focus to the new page. */
function commandFocus(id: CommandId): FocusIntent {
  switch (id) {
    case "assign-me":
    case "copy-link":
    case "archive":
    case "delete":
      return { kind: "panel" };
    default:
      return { kind: "none" };
  }
}

/** Focuses the heading of the open task panel once it shows `key` (it may still be loading). */
function focusPanelHeading(key: string | null, timeoutMs: number) {
  const find = () => {
    const h = document.querySelector<HTMLElement>("[data-panel-heading]");
    return h && (key === null || h.textContent?.trim() === key) ? h : null;
  };
  const start = Date.now();
  const tick = () => {
    const h = find();
    if (h) {
      h.focus();
      return;
    }
    if (Date.now() - start < timeoutMs) setTimeout(tick, 50);
  };
  tick();
}

/** What the server is asked for a query at a level: the words, the scope, and whether to ask at all. */
function searchFor(query: string, level: LevelId | null): { text: string; scope: SearchScope; enabled: boolean } {
  if (level === "archive") return { text: query.trim(), scope: "archived", enabled: true };
  if (level !== null) return { text: query.trim(), scope: "active", enabled: false };
  const p = parseQuery(query);
  return { text: p.text, scope: "active", enabled: !p.commandsOnly };
}

const searchQueryKey = (scope: SearchScope, q: string) => ["search", scope, q] as const;

/**
 * The server half of the task results: debounced (the wait starts at the
 * keystroke itself), cached briefly, cancelled when the text moves on. The
 * request leaves straight from the timer; the query below then observes it.
 */
function useServerSearch(text: string, scope: SearchScope, enabled: boolean, composing: boolean) {
  const qc = useQueryClient();
  const want = enabled ? text : "";
  const [asked, setAsked] = useState<{ scope: SearchScope; q: string }>({ scope, q: "" });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerFor = useRef<string | null>(null);
  const lastText = useRef(want);

  const schedule = useCallback(
    (s: SearchScope, q: string, delay: number) => {
      const k = `${s}|${q}`;
      if (timerFor.current === k) return;
      if (timer.current) clearTimeout(timer.current);
      timerFor.current = k;
      timer.current = setTimeout(() => {
        timer.current = null;
        timerFor.current = null;
        void qc.prefetchQuery({
          queryKey: searchQueryKey(s, q),
          queryFn: ({ signal }) => searchItems({ q, scope: s, limit: SEARCH_LIMIT, signal }),
          staleTime: SEARCH_STALE_MS,
          retry: false,
        });
        setAsked({ scope: s, q });
      }, delay);
    },
    [qc],
  );

  useEffect(() => {
    // An IME composition is not a word yet: nothing is asked (or left pending) until it ends.
    if (composing) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      timerFor.current = null;
      return;
    }
    const sameText = lastText.current === want;
    lastText.current = want;
    if (want === "") {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      timerFor.current = null;
      return;
    }
    if (asked.q === want && asked.scope === scope) return;
    // A new scope for the same words ("Cari di arsip") asks at once; typing waits.
    schedule(scope, want, sameText ? 0 : SEARCH_DEBOUNCE_MS);
  }, [want, scope, asked, schedule, composing]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const q = useQuery({
    queryKey: searchQueryKey(asked.scope, asked.q),
    queryFn: ({ signal }) => searchItems({ q: asked.q, scope: asked.scope, limit: SEARCH_LIMIT, signal }),
    enabled: asked.q !== "",
    staleTime: SEARCH_STALE_MS,
    gcTime: 120_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const current = want !== "" && asked.q === want && asked.scope === scope;
  const pending = want !== "" && (!current || q.isFetching);
  // While the text moves on, keep the previous answer's rows that still match it by key or title.
  let results: SearchResult[] = [];
  let pages: PageSearchHit[] = [];
  if (q.data && want !== "" && asked.q !== "" && asked.scope === scope) {
    results = current ? q.data.results : q.data.results.filter((r) => textMatches(`${r.item.key} ${r.item.title}`, want));
    pages = current ? q.data.pages : q.data.pages.filter((h) => textMatches(h.page.title, want));
  }
  const error = current && !q.isFetching && q.isError ? searchErrorText(q.error) : null;
  return {
    results,
    pages,
    pending,
    error,
    retry: () => void q.refetch(),
    /** Starts the wait from the change handler, a render earlier than the effect would. */
    typed: (query: string, level: LevelId | null) => {
      const next = searchFor(query, level);
      if (next.enabled && next.text !== "") schedule(next.scope, next.text, SEARCH_DEBOUNCE_MS);
    },
  };
}

/** Segments as text; hits in <mark>. Never HTML: the api's text goes in as text nodes. */
function Marked({ segments }: { segments: Segment[] }) {
  return (
    <>
      {segments.map((s, i) =>
        s.hit ? (
          <mark key={i} className="rounded-[3px] bg-accent/20 px-0.5 text-text">
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}

interface Opt {
  id: string;
  kind: "task" | "page" | "recent" | "project" | "view" | "command" | "level" | "archive" | "retry";
  node: ReactNode;
  select: () => void;
  /** Counts as a result for "{n} hasil". */
  result: boolean;
  /** The current value of a level (highlighted first when the level opens). */
  checked?: boolean;
}

interface Group {
  label: string;
  /** The label is read, not shown. */
  hiddenLabel?: boolean;
  /** Shown instead of options (aria-hidden; the live region speaks). */
  note?: ReactNode;
  opts: Opt[];
}

/** The project of a row from another project: emoji and name, truncated. */
function ProjectChip({ project, className }: { project: ProjectRef; className?: string }) {
  return (
    <span className={cn("max-w-[10rem] shrink-0 items-center gap-1 rounded-chip border border-border bg-bg px-2 text-[11px] font-semibold leading-5 text-muted", className)}>
      <span className="sr-only">, proyek </span>
      <span aria-hidden>{project.emoji}</span>
      <span className="truncate">{project.name}</span>
    </span>
  );
}

function TaskLine({ row, q, project, foreign, status }: { row: TaskRow; q: string; project: ProjectRef | null; foreign: boolean; status: string | null }) {
  const it = row.item;
  const where = row.match === "comment" ? "di komentar" : row.match === "description" ? "di deskripsi" : null;
  const snippet = where && row.snippet && row.snippet.length > 0 ? row.snippet : null;
  const chip = foreign && project;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span aria-hidden className="w-5 shrink-0 text-center">
          {TYPE_EMOJI[it.type] ?? TYPE_EMOJI.task}
        </span>
        <span className="sr-only">{TYPE_NAME[it.type] ?? "Task"} </span>
        <span className="shrink-0 text-xs font-semibold tabular-nums text-muted">{it.key}</span>
        <span className="sr-only"> </span>
        <span className="min-w-0 flex-1 truncate text-text">
          <Marked segments={highlight(it.title, q)} />
        </span>
        {/* Another project's row: its project takes the status slot (desktop; phones show it on the second line). */}
        {chip && <ProjectChip project={chip} className="hidden md:inline-flex" />}
        {status && (
          <span className="shrink-0 rounded-chip bg-accent/15 px-2 text-[11px] font-semibold leading-5 text-accent-text">
            <span className="sr-only">, status </span>
            {status}
          </span>
        )}
        {it.archived_at && (
          <span className="shrink-0 rounded-chip border border-border px-2 text-[11px] font-semibold leading-5 text-muted">
            <span className="sr-only">, </span>arsip
          </span>
        )}
      </span>
      {(snippet || chip) && (
        <span className={cn("min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pl-7", snippet ? "flex" : "flex md:hidden")}>
          {chip && <ProjectChip project={chip} className="inline-flex md:hidden" />}
          {snippet && (
            <span className="min-w-0 flex-1 truncate text-xs text-muted group-aria-selected:text-text max-md:basis-full">
              <span className="sr-only">, </span>
              {where}: …<Marked segments={snippet} />…
            </span>
          )}
        </span>
      )}
    </span>
  );
}

/** A page: its title, its project (always: a page has no key to tell), and where the words are in its content. */
function PageLine({ hit, q }: { hit: PageSearchHit; q: string }) {
  const snippet = hit.snippet && hit.snippet.length > 0 ? hit.snippet : null;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex w-5 shrink-0 justify-center">
          <FileText aria-hidden className="size-4 text-muted" />
        </span>
        <span className="sr-only">Halaman </span>
        <span className="min-w-0 flex-1 truncate text-text">
          <Marked segments={highlight(pageTitle(hit.page), q)} />
        </span>
        <ProjectChip project={hit.project} className="hidden md:inline-flex" />
      </span>
      <span className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pl-7", !snippet && "md:hidden")}>
        <ProjectChip project={hit.project} className="inline-flex md:hidden" />
        {snippet && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted group-aria-selected:text-text max-md:basis-full">
            <span className="sr-only">, </span>
            di isi: …<Marked segments={snippet} />…
          </span>
        )}
      </span>
    </span>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-[4px] border border-border bg-bg px-1.5 font-sans text-[11px] font-semibold leading-5 text-muted">{children}</kbd>;
}

function KeysHint({ keys }: { keys: string[] }) {
  return (
    <span className="hidden shrink-0 items-center gap-1 text-[11px] text-muted md:inline-flex">
      <span className="sr-only">, pintasan {keysText(keys)}</span>
      <span aria-hidden className="inline-flex items-center gap-1">
        {keys.map((k, i) => (
          <span key={i} className="inline-flex items-center gap-1">
            {i > 0 && <span>lalu</span>}
            <Kbd>{k}</Kbd>
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * Phones: the height the on-screen keyboard takes from the layout viewport,
 * as --kb-h on the palette (visualViewport; 0 without one or on desktop).
 */
function useKeyboardInset(ref: RefObject<HTMLElement | null>, open: boolean) {
  useEffect(() => {
    const vv = typeof window === "undefined" ? null : window.visualViewport;
    if (!open || !vv) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
        ref.current?.style.setProperty("--kb-h", `${kb}px`);
      });
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, [ref, open]);
}

/**
 * The Ctrl+K palette (spec §5.11): a combobox over one listbox of grouped
 * options, with nested levels for commands that pick a value. Desktop: a
 * centred dialog; phones: a full-screen sheet. Controlled by the provider.
 */
export function CommandPalette(props: CommandPaletteProps) {
  const { state, dispatch } = props;
  const focusAfter = useRef<FocusIntent>({ kind: "opener" });
  const runAfter = useRef<(() => void) | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useKeyboardInset(contentRef, state.open);

  return (
    <RadixDialog.Root open={state.open} onOpenChange={(open) => !open && dispatch({ type: "close" })}>
      <RadixDialog.Portal>
        {/* Phones: the system bar stays visible below the sheet and its overlay. */}
        <RadixDialog.Overlay className="fixed inset-0 z-[60] bg-overlay max-md:bottom-[var(--sysbar-h,0px)]" />
        <RadixDialog.Content
          ref={contentRef}
          data-palette
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            document.querySelector<HTMLInputElement>("[data-palette] input")?.focus();
          }}
          onEscapeKeyDown={(e) => {
            // Esc goes up one level; at the top it closes (through the state, like every other way out).
            // During an IME composition Esc belongs to the IME (it cancels the candidate).
            e.preventDefault();
            if (e.isComposing || e.keyCode === 229) return;
            dispatch({ type: "escape" });
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const intent = focusAfter.current;
            const run = runAfter.current;
            focusAfter.current = { kind: "opener" };
            runAfter.current = null;
            if (intent.kind === "opener") {
              const o = props.opener.current;
              if (o instanceof HTMLElement && o.isConnected && o !== document.body) o.focus();
            } else if (intent.kind === "panel") {
              document.querySelector<HTMLElement>("[data-panel-heading]")?.focus();
            }
            run?.();
            if (intent.kind === "task") focusPanelHeading(intent.key, PANEL_WAIT_MS);
          }}
          className={cn(
            "fixed z-[61] flex flex-col bg-surface text-text shadow-card outline-none",
            // Phones: a full-screen sheet that ends above the system bar, or above the on-screen keyboard
            // (--kb-h, useKeyboardInset) so the last row stays reachable. Desktop: a centred box near the top.
            "inset-x-0 top-0 bottom-[max(var(--sysbar-h,0px),var(--kb-h,0px))] md:bottom-auto",
            "md:inset-auto md:left-1/2 md:top-[12vh] md:max-h-[min(36rem,76vh)] md:w-[min(40rem,calc(100vw-2rem))] md:-translate-x-1/2 md:rounded-card md:border md:border-border",
          )}
        >
          <RadixDialog.Title className="sr-only">Cari atau jalankan perintah</RadixDialog.Title>
          {state.open && (
            <PaletteBody
              key={state.session}
              {...props}
              choose={(intent, run) => {
                focusAfter.current = intent;
                runAfter.current = run;
                dispatch({ type: "close" });
              }}
            />
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

function PaletteBody(props: CommandPaletteProps & { choose: (intent: FocusIntent, run: () => void) => void }) {
  const { state, dispatch, choose } = props;
  const uid = useId();
  const listId = `${uid}-list`;
  const level = state.stack[state.stack.length - 1]?.id ?? null;
  // Task search: the top level (not ">") asks the active scope, the archive level the archived one.
  const { text, scope, enabled: searching } = searchFor(state.query, level);
  const commandsOnly = level === null && parseQuery(state.query).commandsOnly;
  const [composing, setComposing] = useState(false);
  const server = useServerSearch(text, scope, searching, composing);
  // The local pass over the whole store: only when the query, the level or the items change.
  const { localItems, commands, currentProject, levelOptions, onCommand, onOpenProject, onOpenPage, onOpenTask, onOpenView, onOption, projects: projectList, recent: recentRows, statusName, views: viewList } = props;
  const localMatches = useMemo(() => (searching && level === null ? localTaskMatches(localItems, text, SEARCH_LIMIT) : []), [searching, level, localItems, text]);

  const groups = useMemo<Group[]>(() => {
    const out: Group[] = [];
    const cmdOpt = (c: CommandSpec): Opt => ({
      id: `cmd-${c.id}`,
      kind: "command",
      result: true,
      node: (
        <>
          <span className={cn("min-w-0 flex-1 truncate", c.danger && "text-danger")}>{c.label}</span>
          {c.keys && <KeysHint keys={c.keys} />}
          {c.level && <ChevronRight aria-hidden className="size-4 shrink-0 text-muted" />}
        </>
      ),
      select: () => {
        if (c.level) dispatch({ type: "push", level: c.level });
        else choose(commandFocus(c.id), () => onCommand(c.id));
      },
    });
    const taskOpt = (row: TaskRow, prefix: "task" | "recent"): Opt => {
      const project = row.project ?? currentProject;
      const foreign = !!project && project.id !== currentProject?.id;
      const status = foreign ? null : statusName(row.item);
      return {
        id: `${prefix}-${row.item.id}`,
        kind: prefix,
        result: true,
        node: <TaskLine row={row} q={text} project={project} foreign={foreign} status={status} />,
        select: () => {
          if (!project) return;
          const open = row.match === "comment" ? () => onOpenTask(row.item, project, true) : () => onOpenTask(row.item, project);
          choose({ kind: "task", key: row.item.key }, open);
        },
      };
    };

    // A nested level: its choices, filtered by what is typed.
    if (level !== null && level !== "archive") {
      const opts = levelOptions(level)
        .filter((o) => textMatches(o.label, text))
        .map<Opt>((o) => ({
          id: `lvl-${level}-${o.id}`,
          kind: "level",
          result: true,
          checked: !!o.checked,
          node: (
            <>
              {o.emoji && (
                <span aria-hidden className="w-5 shrink-0 text-center">
                  {o.emoji}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {o.checked && (
                <>
                  <Check aria-hidden className="size-4 shrink-0 text-accent-text" />
                  <span className="sr-only">, dipilih</span>
                </>
              )}
            </>
          ),
          select: () => choose(level === "theme" ? { kind: "opener" } : { kind: "panel" }, () => onOption(level, o.id)),
        }));
      // The breadcrumb already names the level: its group label is for screen readers only.
      out.push({ label: LEVEL_TITLE[level], hiddenLabel: true, opts });
      return out;
    }

    if (level === null && text === "" && !commandsOnly) {
      // No query: the last opened tasks and every command.
      const recent = (recentRows ?? []).map((r) =>
        taskOpt({ item: r.item, project: r.project, match: null, snippet: null }, "recent"),
      );
      if (recent.length > 0) out.push({ label: "Terakhir dibuka", opts: recent });
      out.push({ label: "Perintah", opts: commands.map(cmdOpt) });
      return out;
    }

    if (searching) {
      const rows = mergeTaskResults(localMatches, server.results, SEARCH_LIMIT);
      const opts = rows.map((r) => taskOpt(r, "task"));
      if (server.error) {
        opts.push({
          id: "retry",
          kind: "retry",
          result: false,
          node: (
            <>
              <span className="min-w-0 flex-1 font-semibold text-danger">
                {server.error}
                <span className="hidden font-normal text-muted md:inline"> · Enter untuk coba lagi</span>
              </span>
              <RotateCw aria-hidden className="size-4 shrink-0 text-muted" />
            </>
          ),
          select: server.retry,
        });
      }
      out.push({ label: level === "archive" ? "Task arsip" : "Task", opts });
      if (server.pages.length > 0) {
        out.push({
          label: "Halaman",
          opts: server.pages.map((hit) => ({
            id: `page-${hit.page.id}`,
            kind: "page",
            result: true,
            node: <PageLine hit={hit} q={text} />,
            select: () => choose({ kind: "none" }, () => onOpenPage(hit)),
          })),
        });
      }
    }
    if (level === null) {
      if (!commandsOnly) {
        const projects = projectList
          .filter((p) => textMatches(`${p.name} ${p.key}`, text))
          .slice(0, 5)
          .map<Opt>((p) => ({
            id: `prj-${p.id}`,
            kind: "project",
            result: true,
            node: (
              <>
                <span aria-hidden className="w-5 shrink-0 text-center">
                  {p.emoji}
                </span>
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="shrink-0 text-xs font-semibold tabular-nums text-muted">{p.key}</span>
              </>
            ),
            select: () => choose({ kind: "none" }, () => onOpenProject(p)),
          }));
        if (projects.length) out.push({ label: "Proyek", opts: projects });
        const views = viewList
          .filter((v) => textMatches(v.name, text))
          .slice(0, 5)
          .map<Opt>((v) => ({
            id: `view-${v.id}`,
            kind: "view",
            result: true,
            node: (
              <>
                <span className="min-w-0 flex-1 truncate">{v.name}</span>
                <span className="shrink-0 text-xs text-muted">{v.scope === "personal" ? "Pribadi" : "Bersama"}</span>
              </>
            ),
            select: () => choose({ kind: "none" }, () => onOpenView(v)),
          }));
        if (views.length) out.push({ label: "Tampilan", opts: views });
      }
      const cmds = commands.filter((c) => textMatches(`${c.label} ${c.keywords ?? ""}`, text)).map(cmdOpt);
      if (cmds.length) out.push({ label: "Perintah", opts: cmds });
    }
    if (level === null && !commandsOnly && text !== "") {
      // The last row: the same words in the archive.
      out.push({
        label: "",
        opts: [
          {
            id: "archive",
            kind: "archive",
            result: false,
            node: (
              <>
                <Search aria-hidden className="size-4 shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate">Cari di arsip: &quot;{text}&quot;</span>
              </>
            ),
            select: () => dispatch({ type: "push", level: "archive", keepQuery: true }),
          },
        ],
      });
    }
    return out;
  }, [
    level,
    text,
    commandsOnly,
    searching,
    localMatches,
    server.results,
    server.pages,
    server.error,
    server.retry,
    commands,
    currentProject,
    levelOptions,
    onCommand,
    onOpenPage,
    onOpenProject,
    onOpenTask,
    onOpenView,
    onOption,
    projectList,
    recentRows,
    statusName,
    viewList,
    dispatch,
    choose,
  ]);

  const flat = useMemo(() => groups.flatMap((g) => g.opts), [groups]);
  const count = flat.filter((o) => o.result).length;

  // The highlighted option: back to the first whenever the query or the level changes. Once moved, it is the
  // row itself: an answer that puts rows above it does not change what Enter does.
  const resetKey = `${level ?? ""}|${state.query}`;
  const [active, setActive] = useState<{ key: string; index: number; id?: string }>({ key: resetKey, index: 0 });
  const firstIndex = level !== null && level !== "archive" && text === "" ? Math.max(0, flat.findIndex((o) => o.checked)) : 0;
  const kept = active.key === resetKey && active.id !== undefined ? flat.findIndex((o) => o.id === active.id) : -1;
  const index = kept >= 0 ? kept : Math.min(active.key === resetKey ? active.index : firstIndex, flat.length - 1);
  const activeOpt = index >= 0 ? flat[index] : undefined;
  const optId = (o: Opt) => `${uid}-${o.id}`;

  useEffect(() => {
    if (activeOpt) document.getElementById(optId(activeOpt))?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scroll only when the highlighted row changes
  }, [activeOpt?.id]);

  const pendingShown = useSettled(server.pending, LIVE_DELAY_MS) && server.pending;
  const live = useSettled(
    liveText({ q: level !== null && level !== "archive" ? "" : text, pending: searching && server.pending, error: server.error, count }),
    LIVE_DELAY_MS,
  );
  const nothing = searching && !server.pending && !server.error && count === 0 && text !== "";

  const move = (delta: number) => {
    if (flat.length === 0) return;
    const next = (index + delta + flat.length) % flat.length;
    setActive({ key: resetKey, index: next, id: flat[next].id });
  };

  const crumb = breadcrumb(state);
  const placeholder = level === null ? "Cari task, proyek, atau perintah…" : LEVEL_PLACEHOLDER[level];

  return (
    <>
      {/* The focus indicator is the row's accent underline (the input's own outline would box only the text). */}
      <div className="flex items-center gap-2 border-b-2 border-border px-3 focus-within:border-accent max-md:min-h-14 md:px-4">
        <Search aria-hidden className="size-4 shrink-0 text-muted" />
        {crumb && (
          <span className="shrink-0 rounded-chip bg-accent/15 px-2 text-xs font-semibold leading-6 text-accent-text">{crumb}</span>
        )}
        <input
          role="combobox"
          aria-label="Cari task, proyek, atau perintah"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeOpt ? optId(activeOpt) : undefined}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          maxLength={MAX_QUERY_CHARS}
          value={state.query}
          placeholder={placeholder}
          onChange={(e) => {
            dispatch({ type: "query", query: e.target.value });
            if (!(e.nativeEvent as InputEvent).isComposing) server.typed(e.target.value, level);
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            setComposing(false);
            server.typed(e.currentTarget.value, level);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              move(1);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              move(-1);
            } else if (e.key === "Enter") {
              e.preventDefault();
              activeOpt?.select();
            } else if (e.key === "Backspace" && state.query === "" && state.stack.length > 0) {
              e.preventDefault();
              dispatch({ type: "backspace" });
            }
          }}
          style={{ outline: "none" }}
          className="h-12 min-w-0 flex-1 bg-transparent text-lg text-text placeholder:text-muted md:text-base"
        />
        <RadixDialog.Close
          aria-label="Tutup"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text md:hidden"
        >
          <X aria-hidden className="size-5" />
        </RadixDialog.Close>
      </div>

      <div id={listId} role="listbox" aria-label="Hasil" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {groups.map((g, gi) => {
          const headId = `${uid}-g${gi}`;
          const taskGroup = searching && gi === 0;
          // Only other things were found: no heading over nothing.
          if (taskGroup && g.opts.length === 0 && !server.pending && !nothing) return null;
          return (
            <div key={gi} role="group" aria-labelledby={g.label ? headId : undefined} aria-label={g.label ? undefined : "Arsip"} className="[&+&]:mt-2">
              {g.label && (
                <div id={headId} className={g.hiddenLabel ? "sr-only" : "px-2 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-muted"}>
                  {g.label}
                </div>
              )}
              {taskGroup && g.opts.length === 0 && (pendingShown || nothing) && (
                <p aria-hidden className="px-2 py-2 text-sm text-muted">
                  {pendingShown ? "Mencari…" : noMatchText(text)}
                </p>
              )}
              {g.opts.map((o) => {
                const i = flat.indexOf(o);
                const on = i === index;
                return (
                  <div
                    key={o.id}
                    id={optId(o)}
                    role="option"
                    aria-selected={on}
                    data-kind={o.kind}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => !on && setActive({ key: resetKey, index: i, id: o.id })}
                    onClick={() => o.select()}
                    className={cn(
                      "group flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-base md:min-h-9",
                      on ? "bg-accent/10 text-text shadow-[inset_3px_0_0_var(--accent)]" : "text-text",
                    )}
                  >
                    {o.node}
                    <CornerDownLeft aria-hidden className={cn("hidden size-3.5 shrink-0 text-muted md:block", !on && "invisible")} />
                  </div>
                );
              })}
              {taskGroup && g.opts.length > 0 && pendingShown && (
                <p aria-hidden className="px-2 py-1 text-xs text-muted">
                  Mencari…
                </p>
              )}
            </div>
          );
        })}
        {(level !== null ? level !== "archive" : commandsOnly) && flat.length === 0 && (
          <p aria-hidden className="px-2 py-2 text-sm text-muted">
            {noMatchText(text)}
          </p>
        )}
      </div>

      <p className="hidden items-center gap-3 border-t border-border px-4 py-2 text-xs text-muted md:flex">↑↓ pilih · Enter buka · Esc tutup</p>
      <p data-palette-live role="status" className="sr-only">
        {live}
      </p>
    </>
  );
}
