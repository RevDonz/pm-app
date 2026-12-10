"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Monitor, Moon, Sun } from "lucide-react";
import { apiFetch, newMutationId } from "@/lib/api";
import { meKey } from "@/lib/queries";
import { applyTheme } from "@/lib/theme";
import type { ThemePref, User } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { cn } from "@/components/ui/cn";

const options: Array<{ value: ThemePref; label: string; Icon: typeof Sun }> = [
  { value: "light", label: "Terang", Icon: Sun },
  { value: "dark", label: "Gelap", Icon: Moon },
  { value: "system", label: "Ikuti sistem", Icon: Monitor },
];

export function ThemeToggle() {
  const user = useUser();
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (theme: ThemePref) =>
      apiFetch<{ user: User }>("/api/me", { method: "PATCH", json: { theme }, mutationId: newMutationId() }),
    onSuccess: ({ user }) => qc.setQueryData(meKey, user),
  });

  function choose(theme: ThemePref) {
    applyTheme(theme); // instant; the server value wins on the next load
    save.mutate(theme);
  }

  return (
    <div role="group" aria-label="Tema tampilan" className="flex gap-1 rounded-control border border-border p-0.5">
      {options.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={user.theme === value}
          aria-label={label}
          title={label}
          onClick={() => choose(value)}
          className={cn(
            "inline-flex min-h-11 flex-1 md:min-h-9 items-center justify-center rounded-[6px] transition-colors duration-150 ease-out",
            user.theme === value ? "bg-accent/15 text-accent-text" : "text-muted hover:bg-bg",
          )}
        >
          <Icon aria-hidden className="size-4" />
        </button>
      ))}
    </div>
  );
}
