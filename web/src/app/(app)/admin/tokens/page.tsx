"use client";

import { useUser } from "@/lib/user-context";
import { AdminTabs } from "@/components/admin/AdminTabs";
import { AdminTokens } from "@/components/admin/AdminTokens";

export default function AdminTokensPage() {
  const me = useUser();
  if (me.role !== "admin") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold">
        Anda tidak punya akses
      </p>
    );
  }
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <AdminTabs />
      <AdminTokens />
    </div>
  );
}
