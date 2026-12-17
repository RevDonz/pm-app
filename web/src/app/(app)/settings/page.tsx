"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { useUser } from "@/lib/user-context";
import { AdminTokens } from "@/components/admin/AdminTokens";
import { Members } from "@/components/admin/Members";
import { AccountSettings } from "@/components/settings/AccountSettings";
import { AuditSettings } from "@/components/settings/AuditSettings";
import { ApiTokens } from "@/components/settings/ApiTokens";
import { StakeholderSettings } from "@/components/settings/StakeholderSettings";
import { settingsTab, SettingsTabs, type SettingsTabId } from "@/components/settings/SettingsTabs";

/** /settings?tab=…: the person's own settings, and for admins the organisation's. */
export default function SettingsPage() {
  return (
    <Suspense>
      <Settings />
    </Suspense>
  );
}

function Panel({ tab }: { tab: SettingsTabId }) {
  switch (tab) {
    case "akun":
      return <AccountSettings />;
    case "token":
      return <ApiTokens />;
    case "user":
      return <Members />;
    case "stakeholder":
      return <StakeholderSettings />;
    case "semua-token":
      return <AdminTokens />;
    case "audit":
      return <AuditSettings />;
  }
}

function Settings() {
  const user = useUser();
  const tab = settingsTab(useSearchParams().get("tab"));
  const admin = user.role === "admin";
  return (
    // Wide for the token tables; the forms keep a readable line themselves.
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-2xl font-bold">Pengaturan</h1>
      <SettingsTabs active={tab.id} admin={admin} />
      {tab.admin && !admin ? (
        <p role="alert" className="mx-auto mt-10 max-w-md text-center text-lg font-semibold">
          Anda tidak punya akses
        </p>
      ) : (
        <Panel tab={tab.id} />
      )}
    </div>
  );
}
