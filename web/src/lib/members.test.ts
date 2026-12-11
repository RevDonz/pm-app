import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api";
import { isLastAdmin, roleErrorMessage } from "./members";

const u = (id: string, role: "admin" | "member") => ({ id, role });

describe("isLastAdmin", () => {
  it("is true for the only admin", () => {
    expect(isLastAdmin([u("a", "admin"), u("b", "member")], u("a", "admin"))).toBe(true);
  });
  it("is false when another admin exists", () => {
    expect(isLastAdmin([u("a", "admin"), u("b", "admin")], u("a", "admin"))).toBe(false);
  });
  it("is false for members, and with zero admins in a stale list", () => {
    expect(isLastAdmin([u("a", "member")], u("a", "member"))).toBe(false);
    expect(isLastAdmin([], u("a", "member"))).toBe(false);
  });
  it("treats a stale list that lacks the other admin as last admin (server stays authoritative)", () => {
    expect(isLastAdmin([u("a", "admin")], u("a", "admin"))).toBe(true);
  });
});

describe("roleErrorMessage", () => {
  it("maps 409 last_admin to the fixed copy", () => {
    expect(roleErrorMessage(new ApiError(409, "last_admin", "pesan lain"))).toBe("Harus ada minimal satu admin aktif.");
  });
  it("shows the server message for 403 and others", () => {
    expect(roleErrorMessage(new ApiError(403, "forbidden", "Anda tidak punya akses"))).toBe("Anda tidak punya akses");
    expect(roleErrorMessage(new ApiError(422, "invalid", "Peran tidak valid"))).toBe("Peran tidak valid");
  });
  it("falls back for non-API errors", () => {
    expect(roleErrorMessage(new Error("x"))).toBe("Terjadi kesalahan. Coba lagi.");
  });
});
