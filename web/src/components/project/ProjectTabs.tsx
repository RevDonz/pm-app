"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { cn } from "@/components/ui/cn";

/** `since`: the Fase whose protocol the tab needs; absent: every api has it. */
type Tab = { seg: "" | "cycles" | "modules" | "intake" | "pages" | "analytics" | "archive"; label: string; since?: 2 | 3 };

// Order: G87; Analitik sits between Halaman and Arsip (X-13).
const TABS: Tab[] = [
  { seg: "", label: "Task" },
  { seg: "cycles", label: "Siklus", since: 2 },
  { seg: "modules", label: "Modul", since: 2 },
  { seg: "intake", label: "Intake", since: 2 },
  { seg: "pages", label: "Halaman", since: 3 },
  { seg: "analytics", label: "Analitik", since: 2 },
  { seg: "archive", label: "Arsip", since: 2 },
];

/** The tab a /p/[key]/… path belongs to, or null (settings, import: not a tab). The key segment may differ in case. */
export function activeTab(pathname: string): Tab["seg"] | null {
  const rest = pathname.split("/").slice(3); // "", "p", key, …
  const seg = rest[0] ?? "";
  if (seg === "") return "";
  return TABS.some((t) => t.seg === seg) ? (seg as Tab["seg"]) : null;
}

/**
 * What row 2 shows, from the project store: a placeholder until the first snapshot, then every tab the api's
 * protocol has ("fase2": all but Halaman). A snapshot in error keeps all tabs on every project route, so the user
 * still sees where they are and can move on (protocol 4 is the deployed api; a page of a missing tab would answer
 * "belum tersedia" itself). No access: Task only.
 */
export function tabRowFor(st: { project: unknown; status: string; fase2: boolean; fase3: boolean }): "placeholder" | "all" | "fase2" | "task" {
  if (st.project !== null) return st.fase3 ? "all" : st.fase2 ? "fase2" : "task";
  if (st.status === "error") return "all";
  return st.status === "forbidden" ? "task" : "placeholder";
}

// Phone: chips in one line that scrolls sideways (no visible scrollbar; the cut-off chip shows there is more).
// The scroll padding keeps a piece of the chip next to the active one in sight.
// md+: underlined tabs on a hairline; tighter at md, where all seven with the Intake badge must fit 464 px.
const ROW =
  "flex h-11 items-stretch gap-2 overflow-x-auto scroll-px-12 px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:h-10 md:scroll-px-0 md:gap-0 md:border-b md:border-border md:px-0 lg:gap-1";

/** Row 2 while the first snapshot loads: the same height, grey pills, no links, so nothing moves when the tabs arrive. */
export function ProjectTabsPlaceholder() {
  return (
    <div aria-hidden="true" className="-mx-4 md:mx-0">
      <div className={cn(ROW, "overflow-hidden")}>
        {[56, 64, 60, 68, 84, 72, 56].map((w, i) => (
          <div key={i} className="flex shrink-0 items-center">
            <span className="h-11 animate-pulse rounded-chip bg-muted/20 motion-reduce:animate-none md:h-5 md:rounded-control" style={{ width: w + 16 }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Row 2 of the project header (spec §5.4): underlined tabs, h-10, from md up;
 * below md a row of chips 44 px high that scrolls sideways. Against an api
 * older than protocol 3 (`fase2` false) only Task shows; Halaman needs protocol
 * 4 (`fase3`). The Intake badge counts
 * pending requests of this project only (ruling: no cross-project count).
 */
export function ProjectTabs({ projectKey, fase2, fase3, intakePending }: { projectKey: string; fase2: boolean; fase3: boolean; intakePending: number }) {
  const pathname = usePathname();
  const active = activeTab(pathname);
  const base = `/p/${encodeURIComponent(projectKey)}`;
  const tabs = TABS.filter((t) => (t.since === 3 ? fase3 : t.since === 2 ? fase2 : true));
  // On a phone the active chip may sit past the right edge (Arsip): bring it into view.
  const activeLink = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    activeLink.current?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [active]);

  return (
    <nav aria-label="Bagian proyek" className="-mx-4 md:mx-0">
      <ul className={ROW}>
        {tabs.map((t) => {
          const current = active === t.seg;
          const badge = t.seg === "intake" && intakePending > 0;
          return (
            <li key={t.seg} className="flex shrink-0">
              <Link
                ref={current ? activeLink : undefined}
                href={t.seg ? `${base}/${t.seg}` : base}
                aria-current={current ? "page" : undefined}
                aria-label={badge ? `Intake, ${intakePending} menunggu` : undefined}
                className={cn(
                  "inline-flex items-center gap-1.5 whitespace-nowrap text-base font-semibold transition-colors duration-150 ease-out",
                  // Phone chip.
                  "h-11 rounded-chip border px-4",
                  current ? "border-accent bg-accent/10 text-accent-text" : "border-border bg-surface text-muted hover:text-text",
                  // md+: an underlined tab; the 2 px line sits on the row's hairline.
                  "md:-mb-px md:h-10 md:rounded-none md:border-0 md:border-b-2 md:bg-transparent md:px-2 lg:px-3",
                  current ? "md:border-accent-text md:text-text" : "md:border-transparent md:hover:border-border-strong",
                )}
              >
                {t.label}
                {badge && (
                  <span aria-hidden className="rounded-chip bg-accent-text px-1.5 text-xs font-semibold leading-5 text-on-accent tabular-nums">
                    {intakePending > 99 ? "99+" : intakePending}
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
