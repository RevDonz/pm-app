"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { syncSystemTheme } from "@/lib/theme";
import { ApiError } from "@/lib/api";
import { AppNameProvider } from "@/components/brand/AppNameProvider";

export function Providers({ appName, children }: { appName: string; children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            // 4xx answers are final; only retry transient failures.
            retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
          },
        },
      }),
  );
  useEffect(() => syncSystemTheme(), []);
  return (
    <AppNameProvider value={appName}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </AppNameProvider>
  );
}
