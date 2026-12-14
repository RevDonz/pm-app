# Ledger Fase 3a — branch hermes/kalender

Ditulis Hermes (bukan Claude) pada 2026-12-13, atas permintaan pemilik proyek.
Baseline: `5f99d6c wip: Kalender drag, tray and menus (3a T12)` di atas `origin/feat/fase-3a-kalender`.

## T12 (Kalender — drag, tray "Tanpa tenggat", menus, G6) — VERIFIKASI LULUS

Status: kode WIP T12 sudah lengkap; tidak ada perubahan kode yang diperlukan.

Hasil verifikasi (2026-12-13, mesin lokal, branch `hermes/kalender`):
- `cd web && npm install` diperlukan sekali: node_modules lama belum sinkron dengan package.json
  (`@tanstack/react-virtual` terdaftar tetapi belum terpasang → vitest gagal resolve di NoDueTray.tsx).
  Bukan bug kode; setelah install, semua hijau.
- `npx vitest run src/components/calendar src/lib/calendar.test.ts` → 3 file, 53 test LULUS.
- `npx tsc --noEmit` → 0 error (tsbuildinfo dibersihkan dulu, bukan hasil incremental basi).
- Full suite `npx vitest run` → 1784/1784 LULUS (tanpa regresi).
- Cakupan test sesuai Step 1 plan: `moveDuePatch` G6 (due 22→18 dengan start 20 → start 16),
  R19 (tanpa due lama), announcement kalimat spec, Urungkan satu PATCH dengan kedua tanggal lama.
- Working tree bersih: tidak ada commit baru di `hermes/kalender` — pemilik akan push sendiri.

Catatan untuk agent berikutnya:
- Jangan weaken/hapus test, jangan tambah paket, jangan ubah file di luar `web/src` (aturan pemilik).
- `defaultRangeExtractor` yang diimpor NoDueTray.tsx valid (re-export dari `@tanstack/virtual-core`).

## Berikutnya (urut plan)

- T13: Gantt — geometri dan timeline read-only (lihat `docs/superpowers/plans/2026-12-12-fase-3a.md` §Task 13).
- Verifikasi `make test-web` dan E2E `e2e/calendar.spec.ts` (butuh DB e2e; belum dijalankan di mesin ini).