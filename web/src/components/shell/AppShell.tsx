"use client";

import { Menu } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { TooltipProvider } from "@/components/ui/Tooltip";
import { ReconnectBanner } from "./ReconnectBanner";
import { Sidebar } from "./Sidebar";

export function AppShell({ children, reconnecting = false }: { children: ReactNode; reconnecting?: boolean }) {
  const [drawer, setDrawer] = useState(false);

  // Leaving the mobile breakpoint with the drawer open would strand a modal overlay.
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const close = () => mq.matches && setDrawer(false);
    mq.addEventListener("change", close);
    return () => mq.removeEventListener("change", close);
  }, []);

  return (
    <TooltipProvider>
      <div className="flex min-h-dvh">
        <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 border-r border-border bg-surface md:block">
          <Sidebar />
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <ReconnectBanner show={reconnecting} />
          <header className="flex items-center gap-2 border-b border-border bg-surface px-2 py-1 md:hidden">
            <button
              type="button"
              aria-label="Buka menu"
              onClick={() => setDrawer(true)}
              className="inline-flex size-11 items-center justify-center rounded-control hover:bg-bg"
            >
              <Menu aria-hidden className="size-5" />
            </button>
            <span className="text-lg font-bold">pm-app</span>
          </header>
          <main className="min-w-0 flex-1 p-4 md:p-6">{children}</main>
        </div>

        <Dialog open={drawer} onOpenChange={setDrawer} title="Menu" variant="drawer" hideTitle className="md:hidden">
          <Sidebar onNavigate={() => setDrawer(false)} onClose={() => setDrawer(false)} />
        </Dialog>
      </div>
    </TooltipProvider>
  );
}
