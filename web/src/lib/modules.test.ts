import { describe, expect, test } from "vitest";
import { ApiError } from "./api";
import {
  moduleBody,
  moduleErrorText,
  moduleProgressOf,
  moduleProgressText,
  moduleShare,
  pointsProgressText,
  pointsShare,
  sortModules,
  targetText,
  validateModuleDraft,
  withModule,
} from "./modules";
import type { Item, Module, Status } from "./types";

function mod(id: string, name: string): Module {
  return { id, project_id: "p", name, description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-01T00:00:00Z" };
}

test("moduleProgressText: total 20, done 12, cancelled 0 → '12 dari 20 task selesai'; cancelled leave the denominator", () => {
  expect(moduleProgressText({ total: 20, done: 12, cancelled: 0 })).toBe("12 dari 20 task selesai");
  expect(moduleProgressText({ total: 20, done: 12, cancelled: 3 })).toBe("12 dari 17 task selesai");
  // Edges: no task at all, every task cancelled.
  expect(moduleProgressText({ total: 0, done: 0, cancelled: 0 })).toBe("Belum ada task");
  expect(moduleProgressText({ total: 2, done: 0, cancelled: 2 })).toBe("Semua dibatalkan");
});

test("targetText('2027-01-20') → 'Target 20 Jan'", () => {
  expect(targetText("2027-01-20")).toBe("Target 20 Jan");
  // With today: the year only when it is not today's (like the cycle dates).
  expect(targetText("2027-01-20", "2027-01-05")).toBe("Target 20 Jan");
  expect(targetText("2027-01-20", "2026-12-11")).toBe("Target 20 Jan 2027");
});

describe("progress", () => {
  const statuses = [
    { id: "s-todo", category: "unstarted" },
    { id: "s-done", category: "done" },
    { id: "s-cancel", category: "cancelled" },
    { id: "s-wait", category: "awaiting_confirmation" },
  ] as Status[];
  const it = (id: string, status: string, modules: string[] | undefined, points?: number): Item =>
    ({ id, status_id: status, ...(modules ? { module_ids: modules } : {}), ...(points !== undefined ? { estimate_points: points } : {}) }) as Item;

  test("moduleProgressOf counts the module's board tasks; cancelled points leave the denominator", () => {
    const items = new Map(
      [
        it("a", "s-todo", ["m1"], 3),
        it("b", "s-done", ["m1", "m2"], 5),
        it("c", "s-cancel", ["m1"], 8),
        it("d", "s-wait", ["m1"]),
        it("e", "s-done", ["m2"], 2),
        it("f", "s-done", undefined, 13), // module_ids absent = no module (F3)
      ].map((x) => [x.id, x]),
    );
    const p = moduleProgressOf(items.values(), statuses, "m1");
    expect(p).toEqual({ total: 4, done: 1, cancelled: 1, points_total: 16, points_done: 5, points_cancelled: 8 });
    expect(moduleProgressText(p)).toBe("1 dari 3 task selesai");
    expect(pointsProgressText(p)).toBe("5 dari 8 poin selesai");
    expect(moduleShare(p)).toBeCloseTo(1 / 3);
  });

  test("pointsProgressText without points; moduleShare without tasks", () => {
    expect(pointsProgressText({ points_total: 0, points_done: 0, points_cancelled: 0 })).toBe("Belum ada estimasi poin");
    expect(pointsProgressText({ points_total: 8, points_done: 0, points_cancelled: 8 })).toBe("Semua dibatalkan");
    expect(pointsShare({ points_total: 16, points_done: 5, points_cancelled: 8 })).toBeCloseTo(5 / 8);
    expect(pointsShare({ points_total: 0, points_done: 0, points_cancelled: 0 })).toBe(0);
    expect(moduleShare({ total: 0, done: 0, cancelled: 0 })).toBe(0);
    expect(moduleShare({ total: 2, done: 0, cancelled: 2 })).toBe(0);
  });
});

test("sortModules by name, Indonesian collation, case-insensitive", () => {
  expect(sortModules([mod("1", "web"), mod("2", "API"), mod("3", "Billing")]).map((m) => m.name)).toEqual(["API", "Billing", "web"]);
});

test("withModule adds an id once, keeps the others", () => {
  expect(withModule(undefined, "m1")).toEqual(["m1"]);
  expect(withModule(["m2"], "m1")).toEqual(["m2", "m1"]);
  expect(withModule(["m1"], "m1")).toEqual(["m1"]);
});

describe("dialog", () => {
  test("validateModuleDraft: name 1–80, description ≤ 2000, start not after target", () => {
    const ok = { name: "API", description: "", lead_user_id: "", start_date: "", target_date: "" };
    expect(validateModuleDraft(ok)).toEqual({});
    expect(validateModuleDraft({ ...ok, name: "  " })).toEqual({ name: "Nama modul 1–80 karakter." });
    expect(validateModuleDraft({ ...ok, name: "x".repeat(81) })).toEqual({ name: "Nama modul 1–80 karakter." });
    expect(validateModuleDraft({ ...ok, description: "d".repeat(2001) })).toEqual({ description: "Deskripsi modul maksimal 2000 karakter." });
    expect(validateModuleDraft({ ...ok, start_date: "2027-02-01", target_date: "2027-01-01" })).toEqual({ dates: "Tanggal mulai tidak boleh setelah target." });
    // Only one end set: fine.
    expect(validateModuleDraft({ ...ok, start_date: "2027-02-01" })).toEqual({});
  });

  test("moduleErrorText puts each api error next to its field", () => {
    expect(moduleErrorText(new ApiError(409, "module_name_taken", "Nama modul sudah dipakai."))).toEqual({ name: "Nama modul sudah dipakai." });
    expect(moduleErrorText(new ApiError(422, "invalid_module_dates", "Tanggal mulai tidak boleh setelah target."))).toEqual({ dates: "Tanggal mulai tidak boleh setelah target." });
    expect(moduleErrorText(new ApiError(422, "invalid_module_date", "x"))).toEqual({ dates: "x" });
    expect(moduleErrorText(new ApiError(422, "invalid_module_description", "y"))).toEqual({ description: "y" });
    expect(moduleErrorText(new ApiError(422, "invalid_module", "Modul tidak valid."))).toEqual({ lead: "Penanggung jawab ini tidak bisa dipilih. Pilih anggota lain." });
    expect(moduleErrorText(new ApiError(503, "project_busy", "Proyek sedang sibuk. Coba lagi sebentar."))).toEqual({ form: "Proyek sedang sibuk. Coba lagi sebentar." });
    expect(moduleErrorText(new ApiError(0, "network", "offline"))).toEqual({ form: "Gagal menyimpan modul. Coba lagi." });
    expect(moduleErrorText(new ApiError(409, "project_archived", "Proyek ini diarsipkan."))).toEqual({ form: "Proyek ini diarsipkan." });
  });
});

describe("moduleBody", () => {
  const form = { name: " API ", description: "", lead_user_id: "", start_date: "", target_date: "2027-01-20" };
  const saved: Module = { ...mod("m1", "API"), description: "Lama", lead_user_id: "u1", start_date: "2026-12-01", target_date: "2027-01-20" };

  test("create: trimmed name, only the fields that are set", () => {
    expect(moduleBody(form)).toEqual({ name: "API", target_date: "2027-01-20" });
    expect(moduleBody({ ...form, description: "  Endpoint ", lead_user_id: "u1", start_date: "2026-12-01" })).toEqual({
      name: "API",
      description: "Endpoint",
      lead_user_id: "u1",
      start_date: "2026-12-01",
      target_date: "2027-01-20",
    });
  });

  test("edit: only what changed; an emptied field is null; nothing changed is an empty body", () => {
    const same = { name: "API", description: "Lama", lead_user_id: "u1", start_date: "2026-12-01", target_date: "2027-01-20" };
    expect(moduleBody(same, saved)).toEqual({});
    expect(moduleBody({ ...same, name: "API v2", description: " ", start_date: "" }, saved)).toEqual({ name: "API v2", description: null, start_date: null });
    expect(moduleBody({ ...same, lead_user_id: "" }, saved)).toEqual({ lead_user_id: null });
  });
});
