"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { useAppName } from "@/components/brand/AppNameProvider";
import { BrandLogo } from "@/components/brand/Logo";

const Ctx = createContext<(name: string) => void>(() => {});
export const useSetAppName = () => useContext(Ctx);

/** Minimal public frame: one 560px column, the app name in the header, nothing else. */
export function RequesterShell({ children }: { children: ReactNode }) {
  const fallback = useAppName();
  // The api says its APP_NAME with the request's data.
  const [fromApi, setName] = useState<string | null>(null);
  const name = fromApi ?? fallback;
  return (
    <Ctx.Provider value={setName}>
      <div className="min-h-dvh">
        <header className="border-b border-border bg-surface">
          <div className="mx-auto flex max-w-[560px] items-center gap-3 px-4 py-3">
            <p className="flex min-w-0 text-lg font-bold">
              <BrandLogo name={name} className="h-8" />
            </p>
          </div>
        </header>
        <main className="mx-auto max-w-[560px] px-4 py-6">{children}</main>
      </div>
    </Ctx.Provider>
  );
}
