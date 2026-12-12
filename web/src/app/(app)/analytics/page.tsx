import { Suspense } from "react";
import { OverviewSkeleton } from "@/components/analytics/AnalyticsSkeleton";
import { OverviewScreen } from "@/components/analytics/OverviewScreen";

/** Analitik semua proyek (spec §5.5). */
export default function AnalyticsPage() {
  return (
    <Suspense fallback={<OverviewSkeleton />}>
      <OverviewScreen />
    </Suspense>
  );
}
