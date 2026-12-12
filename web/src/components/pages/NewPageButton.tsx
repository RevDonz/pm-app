"use client";

import { Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/Button";

/** "Halaman baru". Busy, it is not `disabled`: a disabled button drops the focus, and a refused create must leave it here. */
export function NewPageButton({ onCreate, busy, className }: { onCreate: () => void; busy: boolean; className?: string }) {
  return (
    <Button data-new-page="" onClick={onCreate} aria-disabled={busy || undefined} aria-busy={busy || undefined} className={className}>
      {busy ? <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <Plus aria-hidden className="size-4" />}
      Halaman baru
    </Button>
  );
}
