"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { useState } from "react";
import { ChevronsUpDown, LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { resetUploads } from "@/lib/attachments";
import { clearAllDrafts } from "@/lib/descriptionDraft";
import { clearAllRecent } from "@/lib/recentItems";
import { unsentPages } from "@/lib/unsentPages";
import { useUser } from "@/lib/user-context";
import { Avatar } from "@/components/ui/Avatar";

export function UserMenu() {
  const user = useUser();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  async function logout() {
    setError(null);
    try {
      await apiFetch("/api/auth/logout", { method: "POST", mutationId: newMutationId() });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal keluar. Coba lagi.");
      return;
    }
    clearAllDrafts();
    resetUploads(); // Task 29: uploads in flight of this session
    unsentPages.dropAll(); // page text that never reached the server: not for whoever uses this tab next
    clearAllRecent(); // Task 36: the palette's recent task keys
    // Navigate without touching the cache: clearing it here would refetch /api/me under the
    // still-mounted layout and race its 401 redirect. The login page empties the cache on mount.
    router.replace("/login");
  }

  return (
    <>
      {error && (
        <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-xs font-semibold text-danger">
          {error}
        </p>
      )}
    <Menu.Root>
      <Menu.Trigger
        data-user-menu
        className="flex min-h-11 w-full items-center gap-2 rounded-control px-2 text-left transition-colors duration-150 ease-out hover:bg-bg"
      >
        <Avatar name={user.name} color={user.avatar_color} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{user.name}</span>
          <span className="block truncate text-xs text-muted">{user.email}</span>
          <span className="sr-only">, menu pengguna</span>
        </span>
        <ChevronsUpDown aria-hidden className="size-4 text-muted" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          side="top"
          align="start"
          sideOffset={6}
          className="z-[60] min-w-48 rounded-card border border-border bg-surface p-1 shadow-card"
        >
          <Menu.Item
            onSelect={logout}
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm outline-none data-[highlighted]:bg-bg md:min-h-9"
          >
            <LogOut aria-hidden className="size-4" />
            Keluar
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
    </>
  );
}
