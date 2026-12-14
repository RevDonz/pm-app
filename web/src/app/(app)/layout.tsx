"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { ApiError } from "@/lib/api";
import { useMe } from "@/lib/queries";
import { applyTheme } from "@/lib/theme";
import { UserProvider } from "@/lib/user-context";
import { AppShell } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const me = useMe();
  const router = useRouter();
  const pathname = usePathname();
  const unauthenticated = me.error instanceof ApiError && me.error.status === 401;

  useEffect(() => {
    if (unauthenticated) {
      const here = pathname + window.location.search + window.location.hash; // a link into a section keeps its #
      router.replace("/login?next=" + encodeURIComponent(here));
    }
  }, [unauthenticated, pathname, router]);

  const theme = me.data?.theme;
  useEffect(() => {
    if (theme) applyTheme(theme); // server value wins over the cached one
  }, [theme]);

  if (me.data) {
    return (
      <UserProvider value={me.data}>
        <AppShell>{children}</AppShell>
      </UserProvider>
    );
  }

  if (me.isError && !unauthenticated) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-lg font-semibold">
          {me.error instanceof ApiError ? me.error.message : "Terjadi kesalahan."}
        </p>
        <Button onClick={() => me.refetch()} loading={me.isFetching}>
          Coba lagi
        </Button>
      </div>
    );
  }

  return (
    <div role="status" className="flex min-h-dvh items-center justify-center text-muted">
      Memuat…
    </div>
  );
}
