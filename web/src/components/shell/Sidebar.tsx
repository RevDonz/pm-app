"use client";

import { Archive, BarChart3, ChevronRight, FileText, Inbox, Plus, Search, Settings, Shield, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { GENERAL_PROJECT, pagesBase } from "@/lib/pages";
import { useArchivedProjects, useProjects } from "@/lib/queries";
import { useNotifications } from "@/lib/sync/notifications";
import { openProject } from "@/lib/sync/socket";
import { useUser } from "@/lib/user-context";
import { useCreatePage } from "@/components/pages/useCreatePage";
import { usePalette } from "@/components/palette/PaletteProvider";
import { cn } from "@/components/ui/cn";
import { NewProjectDialog } from "./NewProjectDialog";
import { ThemeToggle } from "./ThemeToggle";
import { UserMenu } from "./UserMenu";

function NavLink({
  href,
  base = href,
  onNavigate,
  children,
}: {
  href: string;
  /** The link is active on this path and everything under it (default: its own). */
  base?: string;
  onNavigate?: () => void;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const active = pathname === base || pathname.startsWith(base + "/");
  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex min-h-11 items-center gap-2 rounded-control px-3 text-base transition-colors duration-150 ease-out md:min-h-9",
        active ? "bg-accent/15 font-semibold text-accent-text" : "text-text hover:bg-bg",
      )}
    >
      {children}
    </Link>
  );
}

function IconLabel({ Icon, children }: { Icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>; children: ReactNode }) {
  return (
    <>
      <Icon aria-hidden className="size-4 shrink-0 text-muted" />
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </>
  );
}

/**
 * "Diarsipkan (n)" at the bottom of the sidebar (spec §5.3), only when there is
 * one: closed, unless the open page is one of them.
 */
function ArchivedProjects({ onNavigate }: { onNavigate?: () => void }) {
  const archived = useArchivedProjects();
  const pathname = usePathname();
  const [open, setOpen] = useState<boolean | null>(null); // null: not toggled yet
  const listId = useId(); // the sidebar is mounted twice (desktop and the phone drawer)
  const list = archived.data ?? [];
  if (list.length === 0) return null;
  const here = list.some((p) => pathname === `/p/${p.key}` || pathname.startsWith(`/p/${p.key}/`));
  const expanded = open ?? here;

  return (
    <section aria-label="Proyek diarsipkan" className="mt-auto border-t border-border pt-2">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setOpen(!expanded)}
        className="flex min-h-11 w-full items-center gap-2 rounded-control px-3 text-sm font-semibold text-muted hover:bg-bg hover:text-text md:min-h-9"
      >
        <Archive aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">Diarsipkan ({list.length})</span>
        <ChevronRight aria-hidden className={cn("size-4 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none", expanded && "rotate-90")} />
      </button>
      <ul id={listId} hidden={!expanded} className="mt-0.5 flex flex-col gap-0.5">
        {list.map((p) => {
          const href = `/p/${p.key}`;
          const active = pathname === href || pathname.startsWith(href + "/");
          return (
            <li key={p.id}>
              <NavLink href={href} onNavigate={onNavigate}>
                <span aria-hidden className="w-5 shrink-0 text-center opacity-60">
                  {p.emoji}
                </span>
                {/* Muted like the archive it is, but the open one keeps NavLink's accent. */}
                <span className={cn("min-w-0 flex-1 truncate", !active && "text-muted")}>{p.name}</span>
              </NavLink>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** "Halaman": the general pages, and "Halaman baru" to write one without choosing a project. */
function GeneralPages({ onNavigate }: { onNavigate?: () => void }) {
  const me = useUser();
  // The store of the hidden project is only asked for when a page is made.
  const { create, creating } = useCreatePage({ sync: () => openProject(GENERAL_PROJECT.id, me.id), projectId: GENERAL_PROJECT.id, base: pagesBase("") });
  return (
    <div>
      <NavLink href={pagesBase("")} onNavigate={onNavigate}>
        <IconLabel Icon={FileText}>Halaman</IconLabel>
      </NavLink>
      <button
        type="button"
        aria-disabled={creating || undefined}
        aria-busy={creating || undefined}
        onClick={async () => {
          if (await create(null)) onNavigate?.(); // the phone's drawer closes once the page is there
        }}
        className="flex min-h-11 w-full items-center gap-2 rounded-control px-3 text-base text-muted hover:bg-bg hover:text-text md:min-h-9"
      >
        <Plus aria-hidden className="size-4 shrink-0" />
        Halaman baru
      </button>
    </div>
  );
}

/** Sidebar body. Rendered inline on desktop and inside a drawer under 768px. */
export function Sidebar({ onNavigate, onClose }: { onNavigate?: () => void; onClose?: () => void }) {
  const user = useUser();
  const projects = useProjects();
  const count = useNotifications().unreadCount; // live over the socket
  const [newProject, setNewProject] = useState(false);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 pr-2">
        <h2 className="flex items-center gap-2 px-4 pb-2 pt-4 text-lg font-bold">
          <span aria-hidden className="size-6 rounded-control bg-gradient-to-br from-accent to-accent-2" />
          <span className="sr-only">Navigasi utama – </span>
          pm-app
        </h2>
        {onClose && (
          <button
            type="button"
            aria-label="Tutup menu"
            onClick={onClose}
            className="mt-2 inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted hover:bg-bg"
          >
            <X aria-hidden className="size-5" />
          </button>
        )}
      </div>

      <PaletteButton />

      {/*
        relative: the scroller is the containing block of the sr-only spans inside it ("(privat)", "belum dibaca").
        Without it they escape the clip and, far down a long project list, give the window a scrollbar.
      */}
      <nav aria-label="Navigasi utama" className="relative flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 py-2">
        <section aria-labelledby="sidebar-projects">
          <h3 id="sidebar-projects" className="px-3 pb-1 text-xs font-semibold uppercase tracking-wide text-muted">
            Proyek
          </h3>
          {projects.isPending && (
            <p role="status" className="px-3 py-2 text-sm text-muted">
              Memuat proyek…
            </p>
          )}
          {projects.isError && (
            <p className="px-3 py-2 text-sm text-danger">
              Gagal memuat proyek.{" "}
              <button type="button" onClick={() => projects.refetch()} className="inline-flex min-h-11 items-center font-semibold underline md:min-h-9">
                Coba lagi
              </button>
            </p>
          )}
          {projects.data?.length === 0 && <p className="px-3 py-2 text-sm text-muted">Belum ada proyek.</p>}
          <ul className="flex flex-col gap-0.5">
            {projects.data?.map((p) => (
              <li key={p.id}>
                <NavLink href={`/p/${p.key}`} onNavigate={onNavigate}>
                  <span aria-hidden className="w-5 shrink-0 text-center">
                    {p.emoji}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  {p.is_private && (
                    <>
                      <span aria-hidden>🔒</span>
                      <span className="sr-only">(privat)</span>
                    </>
                  )}
                </NavLink>
              </li>
            ))}
          </ul>
          {user.role === "admin" && (
            <>
              <button
                type="button"
                onClick={() => setNewProject(true)}
                className="mt-1 flex min-h-11 w-full items-center gap-2 rounded-control px-3 text-base text-muted hover:bg-bg hover:text-text md:min-h-9"
              >
                <Plus aria-hidden className="size-4 shrink-0" />
                Proyek baru
              </button>
              <NewProjectDialog open={newProject} onOpenChange={setNewProject} onCreated={onNavigate} />
            </>
          )}
        </section>

        <GeneralPages onNavigate={onNavigate} />

        <ul className="flex flex-col gap-0.5">
          <li>
            <NavLink href="/inbox" onNavigate={onNavigate}>
              <IconLabel Icon={Inbox}>Inbox</IconLabel>
              {count > 0 && (
                <span className="rounded-chip bg-accent-text px-1.5 text-xs font-semibold leading-5 text-on-accent">
                  {count > 99 ? "99+" : count}
                  <span className="sr-only"> belum dibaca</span>
                </span>
              )}
            </NavLink>
          </li>
          <li>
            <NavLink href="/analytics" onNavigate={onNavigate}>
              <IconLabel Icon={BarChart3}>Analitik</IconLabel>
            </NavLink>
          </li>
          <li>
            <NavLink href="/settings" onNavigate={onNavigate}>
              <IconLabel Icon={Settings}>Pengaturan</IconLabel>
            </NavLink>
          </li>
          {user.role === "admin" && (
            <li>
              <NavLink href="/admin/members" base="/admin" onNavigate={onNavigate}>
                <IconLabel Icon={Shield}>Admin</IconLabel>
              </NavLink>
            </li>
          )}
        </ul>

        <ArchivedProjects onNavigate={onNavigate} />
      </nav>

      <div className="flex flex-col gap-2 border-t border-border p-2">
        <ThemeToggle />
        <UserMenu />
      </div>
    </div>
  );
}

const noSubscribe = () => () => {};
const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Task 36: the desktop entry to the Ctrl+K palette, at the top of the sidebar (phones use the top bar button). */
function PaletteButton() {
  const palette = usePalette();
  const mac = useSyncExternalStore(noSubscribe, isMac, () => false);
  return (
    <div className="px-2 pb-1 max-md:hidden">
      <button
        type="button"
        aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
        onClick={() => palette.open()}
        className="flex min-h-9 w-full items-center gap-2 rounded-control border border-border bg-bg px-3 text-base text-muted transition-colors duration-150 ease-out hover:border-border-strong hover:text-text"
      >
        <Search aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">Cari…</span>
        <kbd className="rounded-[4px] border border-border bg-surface px-1.5 font-sans text-[11px] font-semibold leading-5">{mac ? "⌘ K" : "Ctrl K"}</kbd>
        <span className="sr-only">, atau jalankan perintah</span>
      </button>
    </div>
  );
}
