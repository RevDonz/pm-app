"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Menu, Search } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { startSocket, useSocketStatus } from "@/lib/sync/socket";
import { toastQueue } from "@/lib/toasts";
import { useUser } from "@/lib/user-context";
import { useAppName } from "@/components/brand/AppNameProvider";
import { BrandLogo } from "@/components/brand/Logo";
import { PaletteProvider, usePalette } from "@/components/palette/PaletteProvider";
import { ShortcutsProvider } from "@/components/shortcuts/ShortcutsProvider"; // Task 37
import { Dialog } from "@/components/ui/Dialog";
import { Snackbar } from "@/components/ui/Snackbar";
import { TooltipProvider } from "@/components/ui/Tooltip";
import { Sidebar } from "./Sidebar";
import { SystemBar } from "./SystemBar";
import { Toasts } from "./Toasts";

// Task 36: the Ctrl+K palette wraps the whole signed-in app.
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <PaletteProvider>
      {/* --- Task 37: single-key shortcuts and the "?" overlay (they run palette commands). */}
      <ShortcutsProvider>
        <Shell>{children}</Shell>
      </ShortcutsProvider>
      {/* --- end Task 37 */}
    </PaletteProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const [drawer, setDrawer] = useState(false);
  const queryClient = useQueryClient();
  const user = useUser();
  const appName = useAppName();
  const socket = useSocketStatus();

  // One realtime connection for the signed-in app.
  useEffect(() => startSocket({ queryClient }), [queryClient]);
  useEffect(() => {
    toastQueue.setSelf(user.id); // never toast your own actions
    return () => toastQueue.setSelf(null);
  }, [user.id]);

  // Leaving the mobile breakpoint with the drawer open would strand a modal overlay.
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const close = () => mq.matches && setDrawer(false);
    mq.addEventListener("change", close);
    return () => mq.removeEventListener("change", close);
  }, []);

  return (
    <TooltipProvider>
      {/* group/shell: the realtime toasts move up while the action snackbar is shown (Toasts.tsx). */}
      <div className="group/shell flex min-h-dvh" data-socket={socket}>
        {/* First in the DOM (it is fixed, so the layout does not change): its buttons sit at the top of the desktop
            screen and must come before the page in keyboard order, not after every card. */}
        <SystemBar />
        <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 border-r border-border bg-surface md:block">
          <Sidebar />
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-2 border-b border-border bg-surface px-2 py-1 md:hidden">
            <button
              type="button"
              aria-label="Buka menu"
              onClick={() => setDrawer(true)}
              className="inline-flex size-11 items-center justify-center rounded-control hover:bg-bg"
            >
              <Menu aria-hidden className="size-5" />
            </button>
            <span className="flex min-w-0 text-lg font-bold">
              <BrandLogo name={appName} className="h-6" />
            </span>
            <PaletteButton />
          </header>
          {/*
            The system bar is outside the page flow. Desktop: its 24 px strip lives in main's md:p-6 top
            padding, so nothing moves. Phone: it covers the bottom of the screen, so the page can scroll clear of it.
          */}
          <main className="min-w-0 flex-1 p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))] md:p-6">{children}</main>
        </div>

        <Toasts />
        {/* Feedback for your own actions (Urungkan); separate from the realtime toasts. */}
        <Snackbar />

        <Dialog open={drawer} onOpenChange={setDrawer} title="Menu" variant="drawer" hideTitle className="md:hidden">
          <Sidebar onNavigate={() => setDrawer(false)} onClose={() => setDrawer(false)} />
        </Dialog>
      </div>
    </TooltipProvider>
  );
}

/** Task 36: on phones the palette opens from a 44 px search button in the top bar (desktop: the sidebar button). */
function PaletteButton() {
  const palette = usePalette();
  return (
    <button
      type="button"
      aria-label="Cari atau jalankan perintah"
      onClick={() => palette.open()}
      className="ml-auto inline-flex size-11 items-center justify-center rounded-control hover:bg-bg"
    >
      <Search aria-hidden className="size-5" />
    </button>
  );
}
