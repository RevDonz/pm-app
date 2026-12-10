/** Loading state: grey columns with pulsing cards (static under reduced motion). */
export function BoardSkeleton() {
  return (
    <div role="status" aria-label="Memuat papan" className="flex gap-3 overflow-hidden">
      {[3, 2, 1, 2].map((n, i) => (
        <div key={i} className="flex w-72 shrink-0 flex-col gap-2 rounded-card border border-border bg-bg/60 p-2">
          <div className="h-9 w-32 animate-pulse rounded-control bg-border motion-reduce:animate-none" />
          <div className="h-11 animate-pulse rounded-control bg-border motion-reduce:animate-none md:h-9" />
          {Array.from({ length: n }, (_, j) => (
            <div key={j} className="h-24 animate-pulse rounded-card bg-border motion-reduce:animate-none" />
          ))}
        </div>
      ))}
      <span className="sr-only">Memuat papan…</span>
    </div>
  );
}
