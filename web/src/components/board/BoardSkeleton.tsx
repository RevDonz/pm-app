const pulse = "animate-pulse bg-muted/20 motion-reduce:animate-none";

function SkeletonColumn({ cards, className }: { cards: number; className: string }) {
  return (
    <div className={`flex shrink-0 flex-col gap-2 rounded-card border border-border bg-bg/60 p-2 ${className}`}>
      <div className={`h-9 w-32 rounded-control ${pulse}`} />
      <div className={`h-11 rounded-control md:h-9 ${pulse}`} />
      {Array.from({ length: cards }, (_, j) => (
        <div key={j} className={`h-24 rounded-card ${pulse}`} />
      ))}
    </div>
  );
}

/** Loading state: a tab strip and one column on a phone, grey columns side by side from md up. */
export function BoardSkeleton() {
  return (
    <div role="status" aria-label="Memuat papan" className="relative">
      <div className="flex flex-col gap-2 md:hidden">
        <div className="flex gap-1 overflow-hidden">
          {[28, 24, 28].map((w, i) => (
            <div key={i} className={`h-11 shrink-0 rounded-control ${pulse}`} style={{ width: `${w * 4}px` }} />
          ))}
        </div>
        <SkeletonColumn cards={3} className="w-full" />
      </div>
      <div className="hidden gap-3 overflow-hidden md:flex">
        {[3, 2, 1, 2].map((n, i) => (
          <SkeletonColumn key={i} cards={n} className="w-60" />
        ))}
      </div>
      <span className="sr-only">Memuat papan…</span>
    </div>
  );
}
