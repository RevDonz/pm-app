import type { ReactNode } from "react";
import { PagesShell } from "@/components/pages/PagesShell";

/** The list stays mounted (its search, its collapsed pages, its scroll) while the page beside it changes. */
export default function PagesLayout({ children }: { children: ReactNode }) {
  return <PagesShell>{children}</PagesShell>;
}
