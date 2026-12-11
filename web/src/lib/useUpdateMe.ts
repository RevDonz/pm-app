"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, newMutationId } from "@/lib/api";
import { meKey } from "@/lib/queries";
import { applyTheme } from "@/lib/theme";
import type { User } from "@/lib/types";

export type MePatch = Partial<Pick<User, "name" | "theme" | "email_notifications" | "email_notify_kinds">>;

/**
 * PATCH /api/me, optimistic: the cached user (and the theme on <html>) change
 * at once; when the server refuses, only the fields this call changed are put
 * back, and only if nothing newer replaced them meanwhile.
 */
export function useUpdateMe() {
  const qc = useQueryClient();
  return useMutation<{ user: User }, Error, MePatch, { before: Partial<User> }>({
    mutationFn: (patch) => apiFetch<{ user: User }>("/api/me", { method: "PATCH", json: patch, mutationId: newMutationId() }),
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: meKey });
      const cur = qc.getQueryData<User>(meKey);
      const before: Partial<User> = {};
      if (cur) {
        for (const k of Object.keys(patch) as Array<keyof MePatch>) (before as Record<string, unknown>)[k] = cur[k];
        qc.setQueryData<User>(meKey, { ...cur, ...patch });
      }
      if (patch.theme) applyTheme(patch.theme);
      return { before };
    },
    onError: (_err, patch, ctx) => {
      const cur = qc.getQueryData<User>(meKey);
      if (!cur || !ctx) return;
      const next: User = { ...cur };
      for (const k of Object.keys(patch) as Array<keyof MePatch>) {
        if (cur[k] === patch[k]) (next as unknown as Record<string, unknown>)[k] = ctx.before[k];
      }
      qc.setQueryData<User>(meKey, next);
      if (patch.theme) applyTheme(next.theme);
    },
    onSuccess: ({ user }, patch) => {
      qc.setQueryData<User>(meKey, user);
      if (patch.theme) applyTheme(user.theme);
    },
  });
}
