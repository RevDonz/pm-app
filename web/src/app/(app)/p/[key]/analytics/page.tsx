import { Suspense } from "react";
import { AnalyticsScreen } from "@/components/analytics/AnalyticsScreen";
import { AnalyticsSkeleton } from "@/components/analytics/AnalyticsSkeleton";

/** Analitik of one project (spec §5.5). Suspense: the range and the filter are read from the URL. */
export default function ProjectAnalyticsPage() {
  return (
    <Suspense fallback={<AnalyticsSkeleton />}>
      <AnalyticsScreen />
    </Suspense>
  );
}
