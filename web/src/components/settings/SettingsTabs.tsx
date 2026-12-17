"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { cn } from "@/components/ui/cn";

/** The tabs of /settings, in order. The first is the default and has no ?tab. */
export const SETTINGS_TABS = [
  { id: "akun", label: "Akun", admin: false },
  { id: "token", label: "Token API", admin: false },
  { id: "user", label: "User", admin: true },
  { id: "stakeholder", label: "Stakeholder", admin: true },
  { id: "semua-token", label: "Semua token", admin: true },
  { id: "audit", label: "Audit", admin: true },
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];
export type SettingsTabId = SettingsTab["id"];

/** The tab of ?tab=; anything unknown is the default. */
export function settingsTab(param: string | null): SettingsTab {
  return SETTINGS_TABS.find((t) => t.id === param) ?? SETTINGS_TABS[0];
}

/**
 * The tab row of /settings, in the style of ProjectTabs: links (the tab is in the URL), chips in one line that
 * scrolls sideways on phones, underlined tabs from md up. Admin tabs are only listed for admins.
 */
export function SettingsTabs({ active, admin }: { active: SettingsTabId; admin: boolean }) {
  // On a phone the active chip may sit past the right edge: bring it into view.
  const activeLink = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    activeLink.current?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [active]);
  return (
    <nav aria-label="Bagian pengaturan" className="-mx-4 md:mx-0">
      <ul className="flex h-11 items-stretch gap-2 overflow-x-auto scroll-px-12 px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:h-10 md:gap-1 md:border-b md:border-border md:px-0">
        {SETTINGS_TABS.filter((t) => admin || !t.admin).map((t) => {
          const current = active === t.id;
          return (
            <li key={t.id} className="flex shrink-0">
              <Link
                ref={current ? activeLink : undefined}
                href={t.id === SETTINGS_TABS[0].id ? "/settings" : `/settings?tab=${t.id}`}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "inline-flex h-11 items-center whitespace-nowrap rounded-chip border px-4 focus-visible:-outline-offset-2 text-base font-semibold transition-colors duration-150 ease-out",
                  current ? "border-accent bg-accent/10 text-accent-text" : "border-border bg-surface text-muted hover:text-text",
                  "md:-mb-px md:h-10 md:rounded-none md:border-0 md:border-b-2 md:bg-transparent md:px-3",
                  current ? "md:border-accent-text md:text-text" : "md:border-transparent md:hover:border-border-strong",
                )}
              >
                {t.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
