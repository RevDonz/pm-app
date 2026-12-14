// The stakeholder list (GET /api/stakeholders): people who can be picked as a task's requester. Every signed-in user
// reads it, only admins change it. A task keeps its own copy of the requester.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, newMutationId } from "./api";
import { EMAIL } from "./quickadd";

export interface Stakeholder {
  id: string;
  name: string;
  email: string;
}

export const stakeholdersKey = ["stakeholders"] as const;

export function useStakeholders(enabled = true) {
  return useQuery({
    queryKey: stakeholdersKey,
    queryFn: () => apiFetch<Stakeholder[]>("/api/stakeholders"),
    enabled,
    staleTime: 60_000,
  });
}

/** Those whose name or email contains `query`, case ignored. */
export function matchStakeholders(list: Stakeholder[], query: string): Stakeholder[] {
  const q = query.trim().toLowerCase();
  return q === "" ? list : list.filter((s) => s.name.toLowerCase().includes(q) || s.email.toLowerCase().includes(q));
}

/** A valid email that no entry has yet: what an admin may still save. */
export function isNewEmail(list: Stakeholder[], email: string): boolean {
  const e = email.trim().toLowerCase();
  return EMAIL.test(e) && !list.some((s) => s.email.toLowerCase() === e);
}

export const REMEMBER_FAILED = "Email belum tersimpan ke daftar stakeholder.";

/**
 * Adds a typed requester to the list (admins). A blank name becomes the email's local part, as on a task. Resolves to
 * null on success (also when somebody else added the email meanwhile), else to what to say.
 */
export function useRememberStakeholder() {
  const qc = useQueryClient();
  return async (name: string, email: string): Promise<string | null> => {
    const addr = email.trim().toLowerCase();
    try {
      await apiFetch("/api/stakeholders", { method: "POST", json: { name: name.trim() || addr.split("@")[0].slice(0, 100), email: addr }, mutationId: newMutationId() });
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "stakeholder_email_exists")) return REMEMBER_FAILED;
    }
    void qc.invalidateQueries({ queryKey: stakeholdersKey });
    return null;
  };
}
