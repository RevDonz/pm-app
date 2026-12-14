import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { stakeholdersKey, type Stakeholder } from "@/lib/stakeholders";
import type { Role, User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";

/**
 * Tests only: what the (app) layout gives every component. The stakeholder list is already cached, so nothing fetches
 * it. `qc` defaults to a fresh client; pass one to read it, or to keep it across re-renders.
 */
export function withProviders(
  ui: ReactNode,
  { role = "member", stakeholders = [], qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }) }: { role?: Role; stakeholders?: Stakeholder[]; qc?: QueryClient } = {},
) {
  const user: User = {
    id: "u-me", email: "saya@x.test", name: "Saya", handle: "saya", role, avatar_color: "#047857",
    theme: "light", email_notifications: true, email_notify_kinds: [],
  };
  if (!qc.getQueryData(stakeholdersKey)) qc.setQueryData(stakeholdersKey, stakeholders);
  return (
    <QueryClientProvider client={qc}>
      <UserProvider value={user}>{ui}</UserProvider>
    </QueryClientProvider>
  );
}
