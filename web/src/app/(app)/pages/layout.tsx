"use client";

import type { ReactNode } from "react";
import { PagesShell } from "@/components/pages/PagesShell";
import { RouteProjectContext } from "@/components/project/routeProject";
import { GENERAL_PROJECT } from "@/lib/pages";

const route = { project: GENERAL_PROJECT, archived: false };

/** /pages: "Halaman umum", pages outside any project. The pages screens of a project, on the api's hidden one. */
export default function GeneralPagesLayout({ children }: { children: ReactNode }) {
  return (
    <RouteProjectContext.Provider value={route}>
      {/* The same frame as a project route: a data-fills child takes the rest of one viewport from md up. */}
      <div className="flex flex-col gap-4 md:has-[>[data-fills]]:h-[calc(100dvh-3rem)]">
        <h1 className="sr-only">Halaman umum</h1>
        <PagesShell>{children}</PagesShell>
      </div>
    </RouteProjectContext.Provider>
  );
}
