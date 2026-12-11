"use client";

import { Settings } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef } from "react";
import { Board } from "@/components/board/Board";
import { BoardSkeleton } from "@/components/board/BoardSkeleton";
import { useCreateItem } from "@/components/board/useCreateItem";
import { ItemPanel } from "@/components/item/ItemPanel";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { ViewToggle, type View } from "@/components/board/ViewToggle";
import { ListView } from "@/components/list/ListView";
import { Presence } from "@/components/shell/Presence";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { flashRemote } from "@/lib/remoteFlash";
import { useProjects } from "@/lib/queries";
import type { SyncEvent } from "@/lib/sync/ProjectSync";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import { toastQueue } from "@/lib/toasts";
import type { Item, Project } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";

export default function ProjectPage() {
  return (
    <Suspense fallback={<BoardSkeleton />}>
      <ProjectRoute />
    </Suspense>
  );
}

function Message({ children, tone = "plain" }: { children: React.ReactNode; tone?: "plain" | "danger" }) {
  return (
    <p role={tone === "danger" ? "alert" : "status"} className={cn("mx-auto mt-16 max-w-md text-center text-lg font-semibold", tone === "danger" && "text-danger")}>
      {children}
    </p>
  );
}

function ProjectRoute() {
  const params = useParams<{ key: string }>();
  let key: string | null;
  try {
    key = decodeURIComponent(params.key).toUpperCase();
  } catch {
    key = null; // malformed escape such as %E0%A4
  }
  const projects = useProjects();

  if (key === null) return <Message>Proyek tidak ditemukan</Message>;
  if (projects.isPending) return <BoardSkeleton />;
  if (projects.isError) {
    return (
      <div className="mt-16 flex flex-col items-center gap-3">
        <Message tone="danger">Gagal memuat proyek.</Message>
        <Button onClick={() => projects.refetch()} loading={projects.isFetching}>
          Coba lagi
        </Button>
      </div>
    );
  }
  const project = projects.data.find((p) => p.key === key);
  if (!project) return <Message>Proyek tidak ditemukan</Message>;
  return <ProjectScreen key={project.id} project={project} />;
}

function ProjectScreen({ project }: { project: Project }) {
  const state = useProject(project.id);
  const { sync } = state;
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const narrow = useMediaQuery("(max-width: 767px)");
  const asked = search.get("view");
  const view: View = asked === "list" || asked === "board" ? asked : narrow ? "list" : "board";
  const createItem = useCreateItem(project, sync);
  const workflow = useWorkflowDialogs(sync, state.statuses);
  const content = useRef<HTMLDivElement>(null);

  const hrefWith = useCallback(
    (set: Record<string, string>) => {
      const q = new URLSearchParams(search.toString());
      for (const [k, v] of Object.entries(set)) q.set(k, v);
      return `?${q.toString()}`;
    },
    [search],
  );
  const itemKey = search.get("item");
  const closePanel = useCallback(() => {
    const q = new URLSearchParams(search.toString());
    q.delete("item");
    const qs = q.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [router, search, pathname]);
  const openKey = useCallback(
    (key: string) => {
      const q = new URLSearchParams(search.toString());
      q.set("item", key);
      router.replace(`${pathname}?${q.toString()}`, { scroll: false });
    },
    [router, search, pathname],
  );
  const itemHref = useCallback((it: Item) => hrefWith({ item: it.key }), [hrefWith]);

  // Someone else's change: flash the card if it is on screen, otherwise a toast.
  useEffect(
    () =>
      sync.onRemoteChange((e: SyncEvent) => {
        // The view re-renders synchronously after this callback; look afterwards.
        setTimeout(() => {
          const st = sync.getState();
          const who = st.members.find((m) => m.id === e.actor_user_id)?.name ?? "Seseorang";
          const itemId = e.type.startsWith("comment.") ? (e.payload as { item_id?: string }).item_id : e.entity_id;
          const el = itemId ? content.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"]`) : null;
          if (el) {
            flashRemote(el.tagName === "LI" ? ((el.firstElementChild as HTMLElement | null) ?? el) : el);
            return;
          }
          const key = itemId ? (st.items.get(itemId)?.key ?? (e.payload as { key?: string }).key) : undefined;
          const what = key ?? "sebuah task";
          const text = e.type === "item.created"
            ? `${who} menambah ${what}`
            : e.type === "item.deleted"
              ? `${who} menghapus sebuah task`
              : e.type.startsWith("comment.")
                ? `${who} berkomentar di ${what}`
                : `${who} mengubah ${what}`;
          toastQueue.push({ actorId: e.actor_user_id ?? "system", actorName: who, text });
        }, 0);
      }),
    [sync],
  );

  if (state.status === "forbidden") {
    return <Message tone="danger">Anda tidak lagi punya akses ke proyek ini</Message>;
  }
  // Board view: from md up the page is one viewport tall so the row scrolls sideways at the window bottom and columns scroll inside.
  // 3rem = 2 x main's md:p-6 (AppShell.tsx). Below md the board is the single-column tab view and scrolls normally.
  const boardFills = view === "board";
  const p = state.project ?? project;
  const loaded = state.project !== null;

  return (
    <div className={cn("flex flex-col gap-4", boardFills && "md:h-[calc(100dvh-3rem)]")}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <span aria-hidden>{p.emoji}</span>
          <span>{p.name}</span>
          <span className="rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">{p.key}</span>
        </h1>
        <div className="flex items-center gap-3">
          <Presence projectId={project.id} members={state.members} />
          <Link
            href={`/p/${encodeURIComponent(project.key)}/settings`}
            aria-label="Pengaturan proyek"
            title="Pengaturan proyek"
            className="inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text md:size-9"
          >
            <Settings aria-hidden className="size-5" />
          </Link>
          <ViewToggle view={view} hrefFor={(v) => hrefWith({ view: v })} />
        </div>
      </header>

      {state.status === "error" && loaded && (
        <p role="status" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
          Gagal memuat ulang papan. Mencoba lagi…
        </p>
      )}

      {!loaded ? (
        state.status === "error" ? (
          <section
            aria-labelledby="load-failed-title"
            className="mx-auto flex w-full max-w-md flex-col items-center gap-3 rounded-card border border-border bg-surface px-6 py-8 text-center shadow-card"
          >
            <h2 id="load-failed-title" className="text-lg font-bold">
              Papan tidak bisa dimuat
            </h2>
            <p role="status" className="text-base text-text">
              Periksa koneksi Anda, lalu coba lagi.
            </p>
            <Button onClick={() => retryProject(project.id)}>Coba lagi</Button>
          </section>
        ) : (
          <BoardSkeleton />
        )
      ) : (
        <div ref={content} aria-busy={state.resyncing || undefined} className={cn("transition-opacity duration-150 ease-out", boardFills && "md:flex md:min-h-0 md:flex-1 md:flex-col", state.resyncing && "opacity-60")}>
          {view === "list" ? (
            <ListView
              project={project}
              sync={sync}
              resyncing={state.resyncing}
              statuses={state.statuses}
              items={state.items}
              members={state.members}
              hrefFor={itemHref}
              onQuickAdd={createItem}
              quickAddDisabled={state.resyncing}
              dropInterceptor={workflow.interceptor}
            />
          ) : (
            <Board
              project={project}
              sync={sync}
              resyncing={state.resyncing}
              statuses={state.statuses}
              items={state.items}
              members={state.members}
              hrefFor={itemHref}
              onQuickAdd={createItem}
              quickAddDisabled={state.resyncing}
              dropInterceptor={workflow.interceptor}
            />
          )}
        </div>
      )}
      {workflow.dialogs}
      {loaded && itemKey && <ItemPanel itemKey={itemKey} project={state} onClose={closePanel} onOpenKey={openKey} />}
    </div>
  );
}
