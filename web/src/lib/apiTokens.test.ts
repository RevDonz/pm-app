import { describe, expect, test } from "vitest";
import { inactiveText, lastUsedText, scopeText, tokenProjectsText, type TokenDTO } from "./apiTokens";

const base: TokenDTO = {
  id: "t1", name: "Laporan mingguan", prefix: "pm_AbC123", scope: "read", all_projects: true, projects: [],
  created_at: "2026-12-01T03:00:00Z", expires_at: "2027-03-12T17:00:00Z", expires_on: "2027-03-12",
  last_used_at: null, revoked_at: null, revoke_reason: null, active: true,
};
const p = (key: string) => ({ id: `id-${key}`, key, name: `Proyek ${key}` });
const hidden = { id: null, key: "Privat", name: "Proyek privat" };

test("scopeText", () => {
  expect(scopeText("read")).toBe("Baca saja");
  expect(scopeText("write")).toBe("Baca dan tulis");
});

test("tokenProjectsText: all projects, keys joined, none left", () => {
  expect(tokenProjectsText(base)).toBe("Semua proyek");
  expect(tokenProjectsText({ ...base, all_projects: false, projects: [p("BIL"), p("OPS")] })).toBe("BIL, OPS");
  expect(tokenProjectsText({ ...base, all_projects: false })).toBe("Tidak ada proyek (sudah dihapus)");
});

test("tokenProjectsText: hidden projects are 'Privat', counted when there are several", () => {
  expect(tokenProjectsText({ ...base, all_projects: false, projects: [p("BIL"), hidden] })).toBe("BIL, Privat");
  expect(tokenProjectsText({ ...base, all_projects: false, projects: [p("BIL"), hidden, hidden] })).toBe("BIL, Privat (2)");
  expect(tokenProjectsText({ ...base, all_projects: false, projects: [hidden] })).toBe("Privat");
});

describe("inactiveText", () => {
  // 18:30Z on 2 Dec is already 3 Dec in WIB.
  const off = (revoke_reason: string | null): TokenDTO => ({ ...base, active: false, revoked_at: "2026-12-02T18:30:00Z", revoke_reason });

  test("inactiveText for user, admin, password, deactivated, restore and expired", () => {
    expect(inactiveText(off("user"))).toBe("Dicabut 3 Des");
    expect(inactiveText(off("admin"))).toBe("Dicabut admin 3 Des");
    expect(inactiveText(off("password"))).toBe("Dicabut otomatis karena password direset");
    expect(inactiveText(off("deactivated"))).toBe("Dicabut karena akun dinonaktifkan");
    expect(inactiveText(off("restore"))).toBe("Dicabut setelah pemulihan database");
    expect(inactiveText({ ...base, active: false })).toBe("Kedaluwarsa 12 Mar 2027");
  });

  test("an unknown reason still says when it was revoked", () => {
    expect(inactiveText(off("sesuatu_baru"))).toBe("Dicabut 3 Des");
  });
});

test("lastUsedText: never, or relative", () => {
  const now = Date.parse("2026-12-12T05:00:00Z");
  expect(lastUsedText(null, now)).toBe("Belum pernah");
  expect(lastUsedText("2026-12-12T03:00:00Z", now)).toBe("2 jam lalu");
});
