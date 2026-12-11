# Reality Check: Fase 2 — feat/fase-2 @ 08268ca

Tanggal: 2026-12-12 · Pemeriksa: Reality Checker (read-only terhadap kode; tidak ada edit/commit, tidak ada subagen)
Kode diuji: worktree `/home/probersama/doni/pm-app-wt/f2` (branch `feat/fase-2` @08268ca, `git status` bersih sebelum dan sesudah), **build produksi** Next.js 16.5.1 standalone + binary api dari branch.
Lingkungan: dev Caddy :8780 → api :8781 / web :8782; Postgres 17 di `pm-app-dev-postgres-1`; Mailpit dev (:1785/:8785); api dengan `TZ=Asia/Jakarta`, `GOMEMLIMIT=768MiB`; host bersama (agen UI Designer memakai kunci yang sama di sela sesi saya).
DB sekali pakai `pm_rc` dan `pm_rc_rollback` (dibuang di akhir). DB dev `pm`, produksi, `~/doni/pm-app-deploy`, dan container lain tidak disentuh.
Bukti (skrip, log, JSON, screenshot): `/tmp/claude-1000/s/113535846256/scratchpad/rc2/` (screenshot di `rc2/shots/`).

## Verdict

**READY** — Fase 2 siap di-deploy, dengan dua syarat proses (bukan temuan produk):
1. re-review CR scoped untuk web round 3 (berjalan paralel, ruling controller) dan review akhir UI Designer kembali tanpa Critical/Important; bila ada perbaikan, ulangi hanya cek yang terdampak;
2. checklist pemilik sebelum rilis tetap berlaku: `govulncheck ./...` (tidak terpasang di host ini) dan HSTS/nosniff dari Caddyfile **produksi** (Caddyfile dev memang tidak memasangnya).

Ringkas: semua suite hijau (Go 705 test top-level / 959 dengan subtest, 0 gagal, 2 skip opt-in; vitest 1.631/1.631; **Playwright 184 passed, 0 failed, 0 flaky, 0 skipped, dijalankan terhadap build produksi**), gerbang performa lulus di build produksi, realtime antar-browser 53–171 ms, tidak ada kebocoran proyek privat, dan latihan rollback ke api+web Fase 1.1 (dibangun dari source) lalu maju lagi berhasil penuh termasuk rekonsiliasi. Tidak ada temuan Critical atau Important. Enam temuan Minor (§6) — kebanyakan keputusan spec/ruling yang perlu diketahui pemilik, bukan bug.

Penilaian realistis: **B+** (implementasi matang, terbukti di build produksi dengan data realistis; sisa catatannya UX/kejelasan angka dan beberapa kriteria spec yang dilonggarkan lewat ruling).

## 0. Setup yang benar-benar dijalankan

Semua yang memakai port 8781/8782 atau memuat dev postgres dijalankan dalam `flock -w 3600 …/e2e.lock <skrip>` (satu skrip per sesi, server dimatikan oleh `trap` skrip itu):

| Sesi | Skrip | Waktu kunci (WIB) | Isi |
|---|---|---|---|
| A | `rc2/sessA.sh` | 04:14:25 – 04:15:59 | `CREATE DATABASE pm_rc` → `pm-api migrate` (versi **23**, dirty=f) → `admin create` → stack produksi → `seed.mjs` → `measure.mjs` |
| B ×3 | `rc2/sessB.sh` | 04:27:15–04:28:36, 04:31:52–04:32:55, 04:33:17–04:33:44 | skenario browser `scenario.mjs` (papan 720, realtime, burndown, palette/no-leak, 24 halaman) |
| T | `rc2/sessT.sh` | 04:28:38 – 04:31:35 | `make test-api` (sebagai `go test -count=1 -json ./...` dengan env Makefile), `bench-search`, run verbose test §8 |
| R | `rc2/sessR.sh` | 04:34:03 – 04:34:42 | latihan rollback (§4) |
| E | `rc2/sessE.sh` | 04:34:51 – 04:46:23 | `make e2e` dengan Playwright memakai **web produksi** di :8782; lalu `make perf-board` |
| C | `rc2/sessC.sh` | 04:47:07 – 04:47:08 | pembersihan |

- Build: `cd web && npm run build` (exit 0) lalu `.next/static` dan `public` disalin ke `.next/standalone`; `PORT=8782 HOSTNAME=0.0.0.0 node server.js`. api: `go build ./cmd/api` → `serve` dengan `DATABASE_URL=…/pm_rc`, `UPLOAD_DIR=rc2/uploads-pm_rc`, SMTP Mailpit.
  - Catatan lingkungan: build pertama **gagal** (`e2e/shortcuts.spec.ts: Cannot find module '@axe-core/playwright'`) karena `node_modules` worktree f2 basi (dependensi baru belum terpasang). `npm ci --prefer-offline` di `web/` (file di-ignore git) memperbaikinya; build Docker (`npm ci` dari lockfile) tidak terdampak. Lihat M6.
- Seed lewat API sungguhan (`rc2/seed.mjs`, 88 s): 2 anggota lewat undangan email (Budi, Sari).
  - **BIL** (publik, 3 anggota): 1.200 task (tipe/prioritas/assignee/label bervariasi; 350 dengan estimasi, 279 dengan tanggal mulai, 600 dengan deskripsi ±1 KB, 300 komentar), lalu 420 dipindah ke Done dan 60 ke Dibatalkan → **720 kartu di 4 kolom terbuka (180 per kolom)**; siklus berjalan "Sprint 49" (7–20 Des, 14 hari) dengan 122 task + siklus mendatang; 3 modul (179 keanggotaan); 44 sub-task; 20 relasi; 10 lampiran (8 PNG nyata → thumbnail, 2 teks); **150 task Done diarsipkan** satu per satu lewat `POST /items/{id}/archive`; 20 permintaan intake (8 dengan email pemohon; 4 ditolak, 3 ditunda, 3 diterima lalu Done, sisanya menunggu); 2 view bersama + 3 view pribadi.
  - **OPS** (privat: Admin + Sari; Budi bukan anggota): 200 task, siklus, modul "Gudang rahasia", 10 arsip.
  - **WEB** (publik): 100 task.
  - Ditolak saat seed (benar): 10 relasi dengan `kind:"duplicate"` → 422 `invalid_kind` (nama yang benar `duplicate_of`; kesalahan skrip saya).
- Rollback: source `feat/fase-1-1` di-`git archive` ke `rc2/v11/`, api dan web 1.1 dibangun dari source dan dijalankan sebagai proses (tanpa image/container baru).

## 1. Checklist Reality Checker (brief T38, spec §8) — setiap butir

| # | Butir | Hasil | Bukti |
|---|---|---|---|
| 1 | `make test-api` hijau | **LULUS** — exit 0 dalam 146 s; 36 paket `ok` (3 tanpa test); **705 test top-level lulus, 959 termasuk subtest, 0 gagal, 2 skip** (`TestSearchLatencyP95` opt-in → dijalankan terpisah di butir 4; `TestSMTPSenderToMailpit` opt-in, jalur Mailpit nyata terbukti lewat seed/E2E) | `rc2/test-api.json`, `rc2/gojson.py` |
| 2 | `make test-web` hijau | **LULUS** — 112 file, **1.631/1.631** (dua kali: sebelum dan sesudah `npm ci`) | `rc2/test-web.log`, `rc2/test-web-2.log` |
| 3 | `make e2e` hijau | **LULUS** — **184 passed, 0 failed, 0 flaky, 0 skipped** (10,5 menit), exit 0, `retries` = 0 di config. Dijalankan dengan Playwright memakai **build produksi** di :8782 (`reuseExistingServer`), api dari `make e2e` sendiri di pm_e2e. Termasuk `views.spec:285` (sort race I1) yang dulu `fixme`. | `rc2/e2e-prod.log` |
| 4a | Burndown: `TestBurndownMatchesHandCountedSprint` | **LULUS** (12 task / 14 hari, timeline spec §8 lengkap: tambah/lepas, poin berubah, Menunggu Konfirmasi → Done pemohon, belum sesuai, batal/hapus/arsip, hapus tanpa baris cakupan, `intake_accept`, 23:59/00:01 WIB, `current` siklus berakhir); juga `TestBurndownEndpointMatchesCompute`, `…CurrentOfEndedCycleIsLastDay` | `rc2/v-burndown.log` |
| 4b | Burndown: angka E2E T32 = papan | **LULUS** — `cycles.spec.ts:74` "today's numbers in the chart summary and table equal the board". Diulang manual di data realistis (§2.3): ringkasan "Sisa 72 dari 144 task" / "Sisa 44 dari 88 poin" = API `current` = hitungan papan + arsip | `rc2/scenario-run1.json` (`burndown`), `shots/cycle-1440.png`, `shots/cycle-table-1440.png`, `shots/burndown-board-list.png` |
| 5a | Search p95 < 100 ms + EXPLAIN | **LULUS** — `PM_SEARCH_BENCH=1 … TestSearchLatencyP95`: 10.000 item + 30.000 komentar, 250 query: **p95 41,25 ms** (number 34,3 / word 47,5 / comment 37,4), p50 27,4, maks 73,7. EXPLAIN dilaporkan: Execution 0,7–24,7 ms, Planning 5–6 ms; **0 `Function Scan`, 0 `ProjectSet`**, `project_members` ada di rencana | `rc2/bench.log` |
| 5b | `palette.perf.spec.ts` | **LULUS terhadap ruling F34** (request → baris pertama < 200 ms; total ≤ 450 ms): 10.000 item, request → baris **55–117 ms**, ketikan → baris **307–369 ms** (debounce 250 ms). Spec asli "< 300 ms termasuk debounce 100 ms" **tidak** terpenuhi secara harfiah — lihat M2 | `rc2/e2e-prod.log:141-146` |
| 6 | Tidak bocor: matriks T1/T13/T14/T21, EXPLAIN inlining, palette non-anggota | **LULUS** — `TestSearchVisibilityMatrix`, `TestLookupVisibilityMatrix`, `TestSearchCommentSnippetVisibility`, `TestSearchVisibilityBeforeLimit`, `TestVisibilityMatrix`, `TestNotificationsFollowVisibilityFixture`, `TestVisibleProjectIDsEqualsCanView`, `TestServeHidesFromNonViewers`, `TestListDisabled503AfterVisibility`, `TestIntakeActionsAuthzMatrix`; EXPLAIN: `TestSearchPlanInlinesVisibility`, `TestList{Viewable,Archived,Notifications}…PlanInlinesVisibility`, `TestCountUnreadPlanInlinesVisibility` — semua pass. E2E `palette.spec.ts:83` pass. Manual di build produksi (§2.4): Budi (bukan anggota OPS) — search semua scope 0 baris OPS, `lookup?key=OPS-12` 404, snapshot/arsip/burndown OPS 404, palette tanpa baris OPS | `rc2/test-api.json`, `rc2/scenario-run3-palette.json`, `shots/palette-budi-noleak.png` |
| 7a | E2E pemohon setelah edit status (T26) | **LULUS** — `statuses.spec.ts:191` "requester flow still works after status edits"; `:121` tambah/ganti nama/warna/urut/hapus, member ikut < 1 s; `TestMigrationDedupesStatusNames` (0014 → "… 2") | `rc2/e2e-prod.log`, `rc2/v-db.log` |
| 7b | Lampiran: header / 413 / sweep (T12, T13) | **LULUS** — `TestServeHeaders` (png, svg, **HTML menyamar `.png`**, thumbnail: `attachment`, `nosniff`, `CSP: sandbox; default-src 'none'`), `TestServeRangeAndConditional` (ETag/Cache-Control), `TestUploadTooLarge` (413 tanpa baris/blob), `TestUploadSVGNeverPreviewed`, `TestSweep`, `TestSweepConcurrentInstances`, `TestRequesterViewHasNoAttachmentKeys`; tanpa sesi `/api/attachments/{id}` → 401 (smoke) | `rc2/test-api.json`, `rc2/sessR.log` |
| 7c | Snapshot growth ≤ 15 % dengan angka T22 | **LULUS (dengan catatan M3)** — `TestSnapshotGrowthUnder15Percent`: tanpa data Fase 2 656.600 → 656.707 B (**+0,02 %**, sama dengan T22); semua item berisi start/estimasi/siklus/modul +27,50 % (dicatat, tidak digerbang — ruling F3). Papan realistis saya (1.053 item): item +**4,95 %**, kabel utuh 657.022 → 705.211 B (**+7,33 %**; gzip 55.295 → 60.668). `TestSnapshotLeanUnder40PercentOfFull` 24,0 %; tidak ada kunci `description` di snapshot | `rc2/v-snapshot.log`, `rc2/measure.json` |
| 7d | Bulk 100/101 (T8, T17, T18) | **LULUS** — `TestReassignBulkThreshold`, `TestArchiveClosedBulkThreshold`, `TestReconcileBulkThreshold`, `TestReconcileIntakeBulkThreshold`, `TestBulkEmitterThreshold`, cycles: hapus siklus 101 → satu `project.resync` `{"reason":"cycle_deleted","items":101}` + 101 baris cakupan, carry-over 101 → `{"reason":"cycle_carry_over","items":101}` (`cycles_test.go:536-650`) | `rc2/test-api.json` |
| 7e | Tab lama `ProjectSyncV2` + E2E protokol (T24) | **LULUS** — vitest `ProjectSync.test.ts:917` (legacy V2 memutar ulang event Fase 2: tanpa error, arsip/intake tidak pernah di `items`, pulih/diterima muncul, `lastSeq` maju). `legacy/ProjectSyncV2.ts` diverifikasi **identik** dengan `web/src/lib/sync/ProjectSync.ts` di `feat/fase-1-1` (hanya header komentar + path import). E2E `protocol.spec.ts:27/:36` pass | `rc2/e2e-prod.log`, `diff` di sesi ini |
| 8 | Latihan rollback | **LULUS** — lihat §4 | `rc2/sessR.log`, `rc2/rollback-v11.json`, `rc2/rollback-f2.json` |

## 2. Bukti di build produksi dengan data realistis

### 2.1 Papan 720 kartu terbuka (desktop 1280×800, admin) — `scenario-run1.json` `board`, `shots/board-1280.png`

| Ukuran | Fase 2 (08268ca) | Fase 1.1 RC (pembanding) |
|---|---|---|
| Kartu pertama tampil | **1,12 s** (socket open 1,14 s) | 2,08 s |
| Kartu ter-mount | **110** (15 per kolom terbuka + 50 Done; ruling F35) | 770 |
| Long task saat muat | 59, 50, 100, **188 ms** | **1.289 ms** |
| Centang/lepas "Saya" (1.053 ↔ 197), 4 putaran | interaksi maks **48 ms**; long task maks **78 ms**; hitungan berubah 142–203 ms | 200–264 ms; Hapus filter blok 491–615 ms |
| "Hapus filter" | 150 ms, **tanpa long task** | 1,0–1,14 s |
| Drag To Do → In Progress | kartu pindah, server `In Progress`, long task 65 ms | 250 + 371 ms |
| Scroll halaman | tidak ada (scrollWidth = clientWidth) | sama |
| Error konsol | 0 | 0 |

`make perf-board` (gerbang resmi F35, build produksi, DB sendiri, 840 task/720 terbuka): **2 passed**; apply: interaksi 40–48 ms, long task **0**; clear: interaksi 24–32 ms, long task 0–**78 ms** (< 100); mounted 110; muat 1,19 s (long task maks 151 ms). (`rc2/perf-board.log`). Isu N1 Fase 1.1 **selesai**.

### 2.2 Realtime antar-browser (Admin A, Budi B, papan 1.053 kartu) — `scenario-run2.json` `realtime`, `shots/realtime-B.png`

| Aksi oleh A | Tampil di B | Target |
|---|---|---|
| Drag Backlog → To Do (UI) | **171 ms** (header kolom B 180 → 181, kartu ter-mount) | < 1 s ✔ |
| Arsipkan task Done (API) | 79 ms (B: 1053 → 1052) | ✔ |
| Pulihkan | 53 ms (→ 1053) | ✔ |
| Terima permintaan intake | 63 ms (→ 1054) | ✔ |
| Ubah judul | 65 ms | ✔ |

E2E dua konteks "< 1 s" (diukur setelah `live()`) lulus untuk setiap entitas spec §8: status (`statuses.spec:121`), relasi (`relations.spec:89`), sub-task (`subtasks.spec:73`), lampiran (`attachments.spec:54`), arsip & pulihkan (`archive.spec:188`), intake buat/terima/tolak/tunda (`intake.spec:86`, `:162`), siklus (`cycles.spec:154`), modul (`modules.spec:39`), view bersama (`views.spec:96`), view pribadi antar-tab pemilik (`views.spec:129`).

Catatan metodologi: run pertama skenario realtime saya gagal karena saya menjatuhkan kartu di kepala kolom (masuk ke **akhir** kolom 180 kartu, di luar 15 kartu yang di-mount di B). Itu perilaku paging yang disengaja (F35; `board.spec:677` membuktikan kartu yang dijatuhkan di tengah kolom panjang ter-render di tempatnya). Run kedua menjatuhkan di atas kartu pertama → 171 ms.

### 2.3 Burndown vs papan (Sprint 49, data realistis) — `scenario-run1.json` `burndown`, `measure.json`

| | Jumlah task | Poin |
|---|---|---|
| API `current` | scope 144, done 72, remaining 72 | 88 / 44 / 44 |
| Ringkasan UI | "Sisa 72 dari 144 task · ideal hari ini 0" | "Sisa 44 dari 88 poin · ideal hari ini 0" |
| Papan `?view=list&cycle=…` | 122 task (38 Done, 12 Dibatalkan) **+ 22 task arsip** di siklus ini (dari `GET …/archived`) = 144; selesai = 38 + 12 (batal dihitung selesai, ruling §5.7) + 22 arsip = 72 | — |

Cocok persis bila arsip ikut dihitung (spec §5.7: "Item arsip … tetap dihitung di siklusnya"). Tetapi halaman siklus menulis "Task · 122" tanpa menyebut 22 task arsip → M1. "Ideal hari ini 0" karena semua task masuk siklus pada hari ke-6 (ideal dihitung dari cakupan di akhir hari pertama = 0) → M4. Tabel: 14 baris.

### 2.4 Palette dan tidak bocor — `scenario-run3-palette.json`, `shots/palette-admin-1440.png`, `shots/palette-budi-noleak.png`

- Admin, build produksi, ±1.500 item: ketikan terakhir → baris server pertama 336–384 ms (debounce 250 ms), 1 request per query. "BIL-142" → "Tidak ada yang cocok" + "Cari di arsip" — benar, BIL-142 diarsipkan (`shots/palette-fail-BIL-142.png`).
- Budi (anggota BIL/WEB, bukan OPS): `GET /api/search` "gudang"/"rahasia"/"sinkron stok"/"OPS-12" → 0 baris OPS; scope `archived` dan `intake` → 0 OPS; `lookup?key=OPS-12` **404** (BIL-12 200); snapshot, arsip, dan burndown siklus OPS **404**. Palette: "Sinkron stok gudang" → 21 baris, 0 OPS. (Regex saya menghitung 1 "baris OPS" untuk query "Gudang rahasia"/"OPS-12" — itu baris "Cari di arsip: \"…\"" yang menggemakan teks query, bukan data OPS.)

### 2.5 Halaman Fase 2 (1440 dan 390, light) — `scenario-run2.json` `pages`, `shots/*-1440.png`, `shots/*-390.png`

24 muatan (Papan, Daftar, Pengaturan, Arsip, Intake, Siklus, detail Siklus, Modul, detail Modul, panel task berlampiran/relasi, panel induk sub-task, view bersama): 1,39–1,91 s sampai socket hidup + networkidle; **0 px scroll horizontal**, **0 error konsol** di kedua lebar. Overlay `?` tampil (`shots/help-overlay-1440.png`); axe untuk overlay 1280/390 dan papan/Siklus/Pengaturan light+dark lulus di E2E (`shortcuts.spec:177,331,400`). Penilaian visual per keadaan (memuat/kosong/gagal, 768–1279 px) adalah wilayah UI Designer (review paralel), tidak saya ulangi.

## 3. Kriteria spec Fase 2 §8 dan spec induk §11

### 3.1 Fase 2 §8

| Kriteria | Status | Bukti |
|---|---|---|
| Burndown = hitungan manual (12 task/14 hari, linimasa lengkap) + E2E angka hari ini = papan | LULUS | §1 #4a/4b, §2.3 |
| Ctrl+K: p95 server < 100 ms (10k item + 30k komentar, EXPLAIN) | LULUS (41,25 ms) | §1 #5a |
| Ctrl+K: ketikan → hasil < 300 ms termasuk debounce | **Dilonggarkan oleh ruling F34** (gerbang 200 ms setelah request: 55–117 ms ✔; total 307–384 ms ✘ terhadap 300, ✔ terhadap target F34 ≤ 450) | §1 #5b, M2 |
| Tidak bocor: matriks Go semua endpoint, kesetaraan `pm_visible_project_ids`, EXPLAIN inline, E2E palette non-anggota | LULUS | §1 #6, §2.4 |
| E2E pemohon setelah status ditambah/diganti nama/diurutkan/dihapus | LULUS | §1 #7a |
| Lampiran: header (biasa, SVG, HTML-sebagai-png, thumbnail), 413 tanpa baris/blob, DTO pemohon tanpa kunci lampiran, sweep yatim > 24 jam, `deleted_attachments`, `Cache-Control: private, no-cache` + ETag | LULUS | §1 #7b |
| Sinkron < 1 s antar-browser untuk semua entitas | LULUS | §2.2 |
| Semua suite hijau | LULUS | §1 #1–3 |
| Tab lama protokol 2 + bilah "Versi baru" | LULUS | §1 #7e |
| Respons dan echo (arsip→pulihkan, terima intake, urutan respons/echo; tanpa toast untuk `archived`/sistem) | LULUS (vitest `ProjectSync.test.ts` blok "protocol 3", `remoteToast.test.ts:17`) | `rc2/test-web.log` |
| Operasi massal 100/101 (reassign, arsip kolom, auto-archive/reconcile, carry-over, hapus siklus) | LULUS | §1 #7d |
| Arsip: 409 `has_open_subtasks` + lewati dengan jumlah, intake tak pernah diarsip, `unarchived_at` dihormati, gerbang tak membuat `ErrStale`, rekonsiliasi | LULUS (`TestArchiveParentWithOpenSubtasks`, `TestArchiveClosedSkipsParentsWithOpenSubtasks`, `TestIntakeItemGates`, `TestAutoArchiveRespectsUnarchivedAt`, `TestArchiveGateIsMemberOnly`, `TestReconcileRestoresOpenArchived`; E2E `archive.spec:100` "1 dilewati karena sub-task belum selesai") | `rc2/test-api.json`, `rc2/e2e-prod.log` |
| Migrasi 0014 nama ganda → "… 2" | LULUS | `rc2/v-db.log` |
| Rollback: `TestMigrateUpDownUp` + image 1.1 terhadap DB baru, smoke, login, papan, pindah kartu | LULUS (UpDownUp sampai **0023**, kepala migrasi saat ini) | §4 |
| Satu pintu status (`MoveItemStatus` satu-satunya `UPDATE … status_id`) | LULUS (`TestOnlyMoveItemStatusWritesStatusID`) | `rc2/v-db.log` |
| Snapshot tanpa `description`; ukuran 1.200 kartu sebelum/sesudah ≤ 15 % | LULUS dengan catatan M3 | §1 #7c |
| Paritas filter `cases.json` Go + Vitest | LULUS (`TestCasesJSON`; vitest `filter.test.ts`) | |
| Intake tidak di snapshot `items`, search `active`, siklus, burndown | LULUS (`TestIntakeNeverOnBoardSearchOrCycles`, `TestIntakeCannotJoinCycle`); di data saya: `items` tanpa intake terbuka, `intake` terpisah (13) | `rc2/measure.json` |
| Shortcut (tidak di input/editor, aktif dengan panel, `G A` ≠ `A`, `N` menutup panel, bisa dimatikan, axe `?`) | LULUS (`shortcuts.spec:55–349`) | `rc2/e2e-prod.log` |
| Palette: fokus kembali, "Terakhir dibuka" membuang 404, Esc naik satu tingkat | LULUS (`palette.spec`, vitest `CommandPalette.test.tsx`) | |
| Keadaan UI (memuat/kosong/gagal) di 390/1024/1440; header 768–1279 / ≥ 1280 | Bagian UI Designer (paralel). Dari saya: 24 halaman tanpa overflow/error, header `header.spec` lulus | §2.5 |
| `deploy/README.md` "Update ke Fase 2": muat ulang tab, rollback web dulu, hanya ke image 1.1 dengan Task 15, uploads di volume, degradasi + rekonsiliasi | LULUS — semua poin ada (`deploy/README.md:225-298`) dan perilakunya sesuai yang saya amati di §4 | |

### 3.2 Spec induk §11

| Kriteria | Status | Bukti |
|---|---|---|
| Kartu yang dipindah muncul di layar lain < 1 s tanpa refresh | LULUS — 171 ms di papan 1.053 kartu (build produksi); `realtime.spec:86` | §2.2 |
| Mencatat bug dari chat: judul + Enter < 10 s | LULUS — `board.spec:25` (1,1 s); input cepat juga di Intake ("Catat permintaan… (Enter)", `intake.spec:99`) | `rc2/e2e-prod.log` |
| Pemohon menerima email, membuka tautan tanpa login, tanggapannya langsung terlihat | LULUS — `requester.spec:98,138,215` + `statuses.spec:191` (setelah edit status) | `rc2/e2e-prod.log` |
| Tim berhenti memakai Trello setelah fase 1 | Tidak bisa diuji di sini (adopsi); Fase 2 tidak meregresi alur Fase 1 (semua spec Fase 1/1.1 tetap hijau) | |

## 4. Latihan rollback (`rc2/sessR.sh`, `sessR.log`, `rollback-*.json`, `shots/rollback-*.png`)

1. `CREATE DATABASE pm_rc_rollback TEMPLATE pm_rc` (versi **23**, dirty=f) + salinan folder uploads. Catatan: brief menyebut "DB di 0022"; kepala migrasi kini 0023 (`0023_fase2_hardening`), jadi saya memakai 0023 — itulah keadaan produksi setelah update.
2. **api 1.1 dari source** (`pm-api-11`, migrasi tertinggi 0011) start pada DB 0023: log `WARN database schema is newer than this binary's migrations; skipping migrate (rollback of the api image?) db_version=23 source_max_version=11` — Task 15 bekerja, tanpa crashloop. **web 1.1 dari source** (standalone) di :8782.
3. `deploy/smoke.sh` versi 1.1: healthz, Referrer-Policy, Cache-Control, Origin asing 403, `/ws` tanpa sesi 401 → ok; HSTS/nosniff FAIL (Caddyfile dev, sama seperti RC 1.1). Smoke versi Fase 2 terhadap api 1.1: tambahan `/api/search` dan `/api/attachments` → 404 (wajar; route Fase 2 belum ada di 1.1).
4. Browser (web+api 1.1): login ✔, papan BIL tampil dalam 1,63 s dengan **"Menampilkan 1220 dari 1220 task"** (150 arsip + 16 intake muncul lagi — degradasi yang didokumentasikan), protokol snapshot 2, tanpa bilah versi, tanpa error. **Drag BIL-12 To Do → In Progress** → server `In Progress` ✔ (`shots/rollback-v11-moved.png`).
5. Gerakan "degradasi" lewat api 1.1 (semua 200): task arsip Done → In Progress; task arsip Done → Dibatalkan; permintaan menunggu → In Progress; ditunda → tetap Backlog; ditolak → To Do; hapus task berkeanggotaan modul (204); buat task baru (BIL-1221, 201).
6. **api + web Fase 2 kembali**: log `reconcile at start: archived items restored to the board count=1`, `stranded intake requests accepted count=2`, `module memberships of deleted items removed count=1`. Keadaan di DB dan API:

| Item | Setelah 1.1 | Setelah maju lagi | Sesuai README |
|---|---|---|---|
| arsip → In Progress | archived, In Progress | **dipulihkan** (`archived_at` null, di papan), aktivitas `unarchived` oleh Sistem | ✔ |
| arsip → Dibatalkan | archived | tetap arsip (kategori tertutup) | ✔ |
| menunggu → In Progress | pending | **`accepted`**, di papan, aktivitas `intake_accepted` Sistem | ✔ |
| ditunda, tetap Backlog | snoozed | tetap di Intake (snoozed) | ✔ |
| ditolak → To Do | declined | **`accepted`**, di papan | ✔ |
| task terhapus berkeanggotaan modul | deleted, 1 keanggotaan | 0 keanggotaan | ✔ |

   Smoke Fase 2: search/attachments tanpa sesi → 401 ✔. Browser Fase 2: papan 1.057 task, protokol 3, drag lagi berhasil.

## 5. Klaim sebelumnya yang dicek silang

- Ledger web round 3 "full e2e 184/0/0" (dev): direproduksi **184/0/0 di build produksi**.
- T22 snapshot +0,02 % / +27,6 %: direproduksi +0,02 % / +27,50 % (Go); papan realistis +4,95 % item / +7,33 % kabel.
- T34/F35 "long task ≤ 71 ms": `make perf-board` maks 78 ms, skenario saya maks 78 ms — masih < 100, margin lebih tipis dari klaim.
- T15/T22 p95 pencarian ±49 ms: sekarang 41,25 ms.
- T38 "palette.perf gagal 1× di bawah beban `make test-api` asing (268 ms > 200)": di run saya 55–117 ms; gerbang ini sensitif beban host (ruling: `make test-api` kini juga di bawah kunci).
- RC 1.1 N1 (skala papan) **selesai**; N2 (komentar offline "Memuat…" selamanya) **selesai** (`Comments.tsx:28,129` + test); N4 (README `git pull`) **selesai** ("`git checkout <tag-atau-commit-Fase-2>`").

## 6. Temuan

### Critical
Tidak ada.

### Important
Tidak ada.

### Minor (urut prioritas)

- **M1 — Halaman siklus: "Task · 122" vs burndown "144 task" tanpa penjelasan.** Task arsip tetap dihitung di siklusnya (spec §5.7), tetapi daftar task di halaman siklus dan papan dengan filter siklus tidak menampilkan/menyebut mereka, dan catatan di bawah grafik hanya menjelaskan Menunggu Konfirmasi. Dengan auto-archive aktif (7/14 hari) di sprint 2 minggu, selisih ini akan sering muncul dan tim akan bertanya "22 task lainnya di mana?".
  Repro: seed di atas (150 Done diarsipkan, 22 di Sprint 49) → `/p/BIL/cycles/<id>`: "Sisa 72 dari 144 task" dan "Task · 122" (`shots/cycle-1440.png`). Usulan: baris "termasuk N task diarsipkan" di bawah ringkasan/daftar, atau tautan ke Arsip dengan filter siklus.
- **M2 — Kriteria spec "Ctrl+K < 300 ms termasuk debounce" diganti ruling F34.** Terukur 307–369 ms (10k item, E2E) dan 336–384 ms (build produksi, data saya); bagian server/render hanya 55–117 ms, sisanya debounce 250 ms (F26, demi batas 60 search/menit). Bukan bug; pemilik perlu tahu angka roadmap ini tidak dipenuhi secara harfiah. Bila ingin < 300 ms: debounce ±150 ms masih memenuhi batas laju untuk pengetik normal.
- **M3 — Pertumbuhan snapshot ≤ 15 % hanya untuk papan yang tidak memakai field Fase 2 secara penuh.** Papan yang setiap kartunya punya tanggal mulai + estimasi + siklus + modul tumbuh +27,5 % (150 B/kartu); papan realistis saya +5–7 %. Gerbang test (ruling F3) hanya pada papan tanpa data Fase 2. Usulan: catat di catatan rilis; bila perlu, gerbang kedua pada campuran realistis.
- **M4 — Garis ideal 0 bila task masuk siklus setelah hari pertama.** Sesuai ruling §5.7 (ideal dari cakupan di akhir hari pertama), tetapi siklus yang diisi pada hari ke-2 atau dibuat mundur menampilkan "ideal hari ini 0" dan garis ideal datar di 0 (`shots/cycle-390.png`). Usulan UX: catatan kecil saat cakupan hari pertama 0 ("Garis ideal dihitung dari task yang ada di hari pertama.").
- **M5 — Snapshot sedikit lebih lambat.** p50 125 ms (min 99, maks 147) untuk 1.053 item + data Fase 2, vs 95–99 ms untuk 1.200 item di RC 1.1 (host bersama, beban tidak sama — indikatif). Masih jauh dari masalah; pantau setelah rilis.
- **M6 — `next build` ikut type-check `e2e/*.spec.ts`.** `tsconfig.json` meng-include `**/*.ts`, sehingga build produksi gagal bila devDependency E2E (`@axe-core/playwright`) tidak terpasang (terjadi di worktree ini dengan `node_modules` basi). Dockerfile menjalankan `npm ci` penuh, jadi image tidak terdampak; tetapi `npm ci --omit=dev` atau `NODE_ENV=production npm ci` akan mematahkan build. Usulan: `exclude: ["e2e"]` di tsconfig build (atau tsconfig terpisah untuk Playwright).

### Catatan lingkungan (bukan temuan)
- HSTS/nosniff FAIL di `smoke.sh` lokal: Caddyfile dev tidak memasangnya (milik Caddyfile produksi), sama seperti RC 1.1.
- Emoji tampil sebagai kotak di Chromium headless VM (font emoji tidak terpasang).
- `?item=` menerima kunci task (`BIL-11`), bukan UUID; `?sv=<id>` tanpa parameter filter view menampilkan chip "Diubah" — keduanya sesuai desain (`views.spec:258`). Dua screenshot panel saya yang memakai UUID menampilkan "Task tidak ditemukan." karena kesalahan skrip saya, bukan produk.

## 7. Pembersihan

- Semua proses saya (api Fase 2, api 1.1, web Fase 2, web 1.1, Next dari `make perf-board`, api dari `make e2e`) dihentikan oleh `trap` skrip masing-masing; port 8781/8782 bebas (diverifikasi di sesi C). Proses lain di host tidak disentuh.
- `DROP DATABASE pm_rc` dan `pm_rc_rollback` (`WITH (FORCE)`); daftar DB sesudahnya: `pm`, `pm_e2e`, `postgres`, template, dan tiga `test_*` milik agen lain. DB `pm` tidak pernah dibuka; `pm_e2e` dan `pm_perf_board` hanya lewat `make e2e` / `make perf-board`.
- Folder uploads `rc2/uploads-pm_rc*` dihapus; **451** email Mailpit ke `*@rc.test` dihapus.
- Worktree f2 tetap bersih (`git status` kosong, HEAD 08268ca). Yang berubah di luar git: `web/node_modules` (dipasang ulang dengan `npm ci` dari lockfile) dan `web/.next/` (build), keduanya di-ignore.
- Kunci E2E dilepas setelah setiap sesi; sesi terakhir selesai 04:47:08 WIB.
