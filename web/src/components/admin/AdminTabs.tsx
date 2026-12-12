"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/components/ui/cn";

const TABS = [
  { href: "/admin/members", label: "Anggota" },
  { href: "/admin/tokens", label: "Token API" },
];

/** The admin pages' tab row, in the style of ProjectTabs: chips on phones, underlined tabs from md up. */
export function AdminTabs() {
  const pathname = usePathname();
  return (
    <nav aria-label="Bagian admin">
      <ul className="flex h-11 items-stretch gap-2 md:h-10 md:gap-1 md:border-b md:border-border">
        {TABS.map((t) => {
          const current = pathname === t.href;
          return (
            <li key={t.href} className="flex shrink-0">
              <Link
                href={t.href}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "inline-flex h-11 items-center whitespace-nowrap rounded-chip border px-4 text-base font-semibold transition-colors duration-150 ease-out",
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
