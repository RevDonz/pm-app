import { Skeleton } from "@/components/ui/Skeleton";

/** The text of a page while it opens: five lines. */
export function PageTextSkeleton() {
  return (
    <div role="status" aria-busy="true" data-page-skeleton="" className="flex flex-col gap-3 pt-2">
      <span className="sr-only">Memuat halaman…</span>
      {[100, 92, 97, 85, 40].map((w) => (
        <div key={w} aria-hidden style={{ width: `${w}%` }}>
          <Skeleton className="h-4 rounded-control" />
        </div>
      ))}
    </div>
  );
}
