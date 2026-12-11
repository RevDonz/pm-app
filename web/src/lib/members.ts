import { ApiError } from "@/lib/api";
import type { User } from "@/lib/types";

export const LAST_ADMIN_MESSAGE = "Harus ada minimal satu admin aktif.";

/** True when `u` is an admin and no other admin is in the (active-users) list. */
export function isLastAdmin(users: readonly Pick<User, "id" | "role">[], u: Pick<User, "id" | "role">): boolean {
  if (u.role !== "admin") return false;
  return !users.some((o) => o.id !== u.id && o.role === "admin");
}

/** The text for a failed role change or deactivation: 409 last_admin gets the fixed copy, others the server's message. */
export function roleErrorMessage(err: unknown): string {
  if (err instanceof ApiError && err.code === "last_admin") return LAST_ADMIN_MESSAGE;
  return err instanceof ApiError ? err.message : "Terjadi kesalahan. Coba lagi.";
}
