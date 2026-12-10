"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

const Ctx = createContext<(name: string) => void>(() => {});
export const useSetAppName = () => useContext(Ctx);

/** Minimal public frame: one 560px column, the app name in the header, nothing else. */
export function RequesterShell({ children }: { children: ReactNode }) {
  const [name, setName] = useState("pm-app");
  return (
    <Ctx.Provider value={setName}>
      <div className="min-h-dvh">
        <header className="border-b border-border bg-surface">
          <div className="mx-auto flex max-w-[560px] items-center gap-3 px-4 py-3">
            <span aria-hidden className="size-8 rounded-control bg-gradient-to-br from-accent to-accent-2" />
            <p className="text-lg font-bold">{name}</p>
          </div>
        </header>
        <main className="mx-auto max-w-[560px] px-4 py-6">{children}</main>
      </div>
    </Ctx.Provider>
  );
}
