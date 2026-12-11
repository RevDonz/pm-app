# Reality Check: Fase 1.1 ("pengerasan") — feat/fase-1-1 @ 13b01d5

Tanggal: 2026-12-11 · Pemeriksa: Reality Checker (read-only terhadap kode; tidak ada edit/commit)
Kode diuji: worktree `/home/probersama/doni/pm-app-wt/fe` (detached 13b01d5), **build produksi** Next.js standalone + binary api dari branch.
Lingkungan: dev Caddy :8780 → api :8781 / web :8782, DB sekali pakai `pm_rc` (dibuang di akhir), Mailpit dev, host Xeon Gold 6138 @ 2.0 GHz (load ±4–7 dari pengguna lain), zona proses **+07:00** (Asia/Jakarta).
Kunci E2E (`/tmp/claude-1000/s/113535846256/scratchpad/e2e.lock`) dipegang sepanjang sesi (14:36:54 WIB → selesai).
Bukti (skrip, log, JSON, screenshot): `/tmp/claude-1000/s/113535846256/scratchpad/rc/`.

## Verdict

**READY** — papan siap menggantikan Trello untuk tim ini; Fase 1.1 boleh digabung ke Fase 2.

Tidak ada isu blocking: semua kriteria §8 spec Fase 1.1 dan §11 spec induk terbukti di build produksi dengan 1.200 task, dan ketiga suite hijau (Go 388 test top-level / 428 dengan subtest lulus, 1 skip opt-in; vitest 1.255/1.255; Playwright 109/109, 0 flaky).
Catatan terpenting (non-blocking, lihat §6 N1): filter < 100 ms terpenuhi di tingkat fungsi (unit, sesuai definisi spec) dan untuk teks/label di UI, tetapi **mempersempit dari papan penuh (200–264 ms) dan Hapus filter (blok 0,5–0,6 s) tidak** pada papan dengan 720 kartu di kolom terbuka. Ini batas skala, bukan bug kebenaran; wajib masuk backlog Fase 2.

## 0. Setup yang benar-benar dijalankan

- `CREATE DATABASE pm_rc` → `pm-api migrate` (versi 11, dirty=f) → `pm-api admin create` (admin@rc.test).
- `cd web && npm run build` (exit 0, Next 16.5.1 Turbopack) → salin `.next/static` dan `public` ke `.next/standalone` → `PORT=8782 HOSTNAME=127.0.0.1 node server.js`. api: `go build ./cmd/api` → `serve` dengan `DATABASE_URL=…/pm_rc`, `BASE_URL=http://localhost:8780`, SMTP Mailpit.
- Seed lewat API sungguhan (`seed.mjs`): 2 anggota lewat undangan email (Budi, Sari), proyek publik `BIL`, 5 label, **1.200 task lewat `POST /api/projects/{id}/items`** (tipe/prioritas bervariasi, 0–2 assignee, 0–2 label), 420 dipindah ke Done dan 60 ke Dibatalkan lewat `POST /api/items/{id}/move` (create di Done ditolak 422 `invalid_initial_status` — sesuai desain), lalu deskripsi TipTap realistis (3 paragraf ±200 karakter + bullet list 4 butir, ±1,3 KB) di **semua** 1.200 task lewat `PATCH` dengan `expected_description_rev`. Seed 58 s. Sebaran akhir: Backlog 180, To Do 180, In Progress 180, In Review 180, Done 420, Dibatalkan 60 → **720 kartu di kolom terbuka** (kasus berat; kolom terbuka tidak dibatasi).

## 1. Snapshot, papan 1.200 kartu, filter

### 1.1 Ukuran dan waktu snapshot (`measure.mjs`, `measure-all.txt`)

| | Byte | gzip | Catatan |
|---|---|---|---|
| Snapshot Fase 1.1 (ringkas, terukur di kabel) | **760.602** | 63.431 | 1.200 item, tidak ada kunci `description`, `has_description`=1.200, `protocol: 2` |
| Bentuk Fase 1 (dibangun ulang: + `description` dari `GET /api/items/{id}`, − 2 field baru) | 2.320.286 | 100.531 | |
| Rasio | **32,8 %** | 63 % | target spec §5.2 < 40 % → **LULUS** |
| T4 (ledger, INSERT…SELECT di test Go) | 2.750.606 → 668.606 | – | 24,3 % |

Selisih dengan T4 masuk akal: seed saya memberi lebih banyak label/assignee per kartu dan judul lebih panjang (ringkas 761 KB vs 669 KB), dan deskripsi sedikit lebih pendek. Dengan deskripsi hanya di separuh task rasionya 48,7 % (761 KB vs 1.564 KB) — target < 40 % bergantung pada deskripsi yang benar-benar terisi; untuk papan Trello hasil impor yang deskripsinya jarang, penghematannya lebih kecil (tetap tidak pernah lebih besar).
Waktu `GET /api/projects/{id}/snapshot` lewat Caddy, 12 kali: p50 **95–99 ms**, min 71–87, maks 103–127 ms.

### 1.2 Papan bisa dipakai (`board.mjs`, `board-result.json`, CPU host 1×)

Desktop 1280×800:
- Muat `/p/BIL` → kartu pertama **2,08 s**, socket open 2,10 s; 770 kartu ter-mount (Done/Dibatalkan dibatasi 50 + "Tampilkan 50 lainnya"). Long task saat muat: **1.289 ms** (+119, 72, 54). Tidak ada error konsol. Tidak ada scroll halaman (scrollWidth = clientWidth = 1280, tinggi = 800): papan setinggi layar, scroll per kolom.
- Scroll kolom To Do sampai bawah (40 × wheel 600 px): scrollTop 24.000/24.702, **tanpa long task** (`desktop-scrolled.png`).
- Drag BIL kartu To Do → In Progress (mouse): kartu pindah, server `In Progress`; long task 250 ms (angkat) + 371 ms (lepas) (`desktop-dragging.png`).
- Buka panel: deskripsi tampil **422 ms** setelah klik (`desktop-panel.png`).

Phone 390×844 (isMobile, touch):
- Tampilan bawaan **Daftar** (100 baris per halaman): kartu pertama 0,75–0,96 s; long task maks 149 ms; tidak ada scroll horizontal (`phone-list.png`).
- Papan: tab kolom (`phone-board.png`), scroll, menu **Pindahkan … ke…** memindah BIL-16/BIL-36 ke In Review (server terkonfirmasi) (`phone-move-menu.png`).
- Sheet filter: centang "Saya" → "Lihat 240 task" 109 ms; URL `?view=board&assignee=me`; tombol bernama "Filter, 1 aktif" (`phone-filter-sheet.png`, `phone-filtered.png`).

### 1.3 Filter (< 100 ms) dan state URL

- **Unit (kriteria spec §5.7/§8):** `filter.test.ts:168–192` mengevaluasi 1.200 kartu dan menegaskan < 100 ms — lulus di `make test-web`.
- **Ujung ke ujung di build produksi** (Event Timing API = input sampai frame berikut; long task = blok main thread):

| Aksi (1.200 kartu, CPU 1×) | Interaksi maks | Long task setelahnya | Sampai teks hitungan berubah |
|---|---|---|---|
| Ketik teks (`q`), per tombol | **24–32 ms** | tidak ada | – |
| Centang label (dari 240 → 160) | **24–72 ms** | tidak ada | 72–134 ms |
| Centang "Saya" dari papan penuh (1.200 → 240), 4× | **200–264 ms** | 147–174 ms | 425–533 ms |
| Lepas "Saya" / **Hapus filter** (240 → 1.200), 4× | 16–80 ms | **491–615 ms** | 1,0–1,14 s |

  Teks dan label memenuhi < 100 ms; **mempersempit dari papan penuh dan menghapus filter tidak**: biaya ada di mount/unmount ±720 kartu `useSortable` di kolom terbuka, bukan di `matches()`.
- Dengan throttling CPU 4× (proxy laptop/HP kelas bawah, `board-result-cpu4x.json`): muat papan 6,4 s (long task 4,1 s), Hapus filter 2,0–3,3 s beku, drag 1,3 s + 1,5 s long task, scroll kolom menghasilkan long task 55–105 ms per wheel, buka panel 2,1 s.
- **State URL:** `?assignee=me&label=<uuid>&q=ekspor` bertahan setelah reload (hitungan sama "160 dari 1200", kotak cari terisi), Papan → Daftar (`&view=list`, 100 baris + paginasi) → Papan tetap membawa filter. **LULUS.**

## 2. Realtime antar-browser, bilah sistem, offline (`realtime.mjs`, `realtime-result.json`)

Tiga konteks: Admin desktop (A), Budi desktop (B), Budi phone 390 (P), semua di papan 1.200 kartu.

| Cek | Hasil | Target |
|---|---|---|
| A drag kartu Backlog → To Do, muncul di kolom B | **657 ms** | < 1 s ✔ |
| A ubah judul di panel, kartu B berubah | **132 ms** | ✔ |
| A kirim komentar, panel B (task sama) menampilkannya | **142 ms** | ✔ |
| Matikan api **saya** (`kill`) → bilah "Menyambung ulang… Halaman akan diperbarui otomatis." | A 1.766 ms, B (panel terbuka) 1.639 ms, P 1.579 ms | ≤ 2 s ✔ |
| Papan bergeser? | kolom Backlog y=130 sebelum dan sesudah | tidak bergeser ✔ |
| Tombol Tutup panel B saat bilah tampil | `elementFromPoint` = tombol (bisa diklik) | ✔ |
| Bilah di phone | menempel bawah: top 800, bottom 844, tinggi 44 px | ✔ |
| api tetap mati → `failing` | 31,4 s ("Belum bisa tersambung ke server. Halaman mungkin belum terbaru." + Coba lagi / Muat ulang) | 5 percobaan & ≥ 30 s ✔ |
| `failing` di phone 390 terbaca | tinggi 96 px, teks 2 baris utuh, tombol 85×44 & 96×44 di dalam layar, tanpa overflow (`sys-failing-phone.png`) | ✔ |
| Panel terbuka saat `failing` | baris inline + **Coba lagi** di panel (`sys-failing-panel.png`) | ✔ |
| Hidupkan api lagi → bilah hilang | api sehat 349 ms setelah start; A pasif **1.338 ms**, B 547 ms, P (pulih sendiri) ±0 ms | ≤ 2 s ✔ |
| Setelah pulih, move lewat API sampai di B | 588 ms | ✔ |
| `context.setOffline(true)` → "Anda sedang offline…" | **186 ms** | seketika ✔ |
| Offline: buka task | panel terbuka dari store; deskripsi "Gagal memuat deskripsi. Coba lagi"; komentar "Memuat komentar…" (`offline-panel.png`) | ✔ (lihat catatan) |
| Offline: tutup task | tertutup, tetap di app | ✔ |
| Online lagi → bilah hilang | 115 ms | ✔ |
| 10 × (pindah halaman + reload) | **0** pemberitahuan | anti-sasaran ✔ |

## 3. Fitur Fase 1.1 ujung ke ujung (`features.mjs`; output konsol dikutip di bawah)

- **Ganti peran:** Admin › Anggota, select "Peran Sari Dewi" member → admin (`roles-promoted.png`). Sari (admin) mengundang `calon-…@rc.test` → 201, email masuk Mailpit, `GET /api/invites/{token}` 200. Admin menurunkan Sari → member: undangan itu langsung **404 `invite_invalid`**, `accept` 404, Sari `POST /api/invites` **403**, halaman admin Sari menampilkan "Anda tidak punya akses" dan menu Admin hilang (`roles-sari-after.png`). Admin terakhir: opsi Anggota disabled + "Harus ada minimal satu admin aktif." (sebelum dan sesudah). ✔
- **Preferensi email per jenis:** default Budi = assigned ✔, mentioned ✔, requester_replied ✔, commented ✗, status_changed ✗ (sesuai Ruling roadmap) (`email-settings.png`). Mention lewat editor komentar UI ("@Bud" → pilih Budi Santoso, `mention-suggest.png`) → email **"[BIL-1201] Admin RC menyebut Anda di BIL-1201"** sampai di Mailpit (dicari per penerima) dalam **3,5 s**. Budi mematikan "Anda di-mention" → `email_notify_kinds = [assigned, requester_replied]`, `email_notifications` lama = true (cermin). Mention kedua → notifikasi in-app tetap masuk, **0 email** setelah 10 s. "Matikan semua email" → `[]`, "Kembalikan ke bawaan" → 3 jenis bawaan. ✔
- **Pemohon:** task In Progress → menu Pindahkan → Menunggu Konfirmasi → dialog "Kirim konfirmasi ke pemohon" (nama, email, catatan) → email "Mohon konfirmasi" dengan tautan `/r/…`; dibuka **tanpa login** di phone 390 (`requester-page.png`), "Sudah sesuai" → "Ya, sudah sesuai" → status Selesai; developer melihat kartu di Done **378 ms** kemudian (`requester-dev-done.png`). Nama pemohon tanpa email tersimpan (`{"name":"Budi Pemohon","email":""}`). ✔
- **Draf deskripsi:** ketik di deskripsi tanpa Simpan → reload → "Ada draf deskripsi yang belum disimpan (baru saja)." → Pulihkan → teks kembali → Simpan → server berisi teks, `description_rev` 1 → 2 (`draft-notice.png`). ✔
- **reload_required / rev lama:** `PATCH` deskripsi tanpa `expected_description_rev` (bentuk bundle Fase 1) → **409 `reload_required`** "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi."; dengan rev lama → **409 `version_conflict`** + DTO lengkap; deskripsi di server tidak berubah. ✔
- **Input cepat di papan terfilter** (`?assignee=me`): "Tersembunyi oleh filter RC" di To Do → `role=status` "BIL-1205 dibuat, tapi tersembunyi oleh filter." + Hapus filter / Buka task (`quickadd-hidden-notice.png`); Buka task membuka panel task itu; Hapus filter → URL `/p/BIL`. ✔
- **Done terbatas, api +07:00:** Done 421–423 kartu, 50 tampil. Drag kartu In Review → Done: kartu terlihat pada 0,2 s / 1 s / 3 s, server `Done`, `updated_at` = `…+07:00`; browser kedua (Budi, muat baru) juga melihat kartu itu di 50 teratas (`capped-done.png`, `capped-done-otherbrowser.png`). Bug P2 dari T14 terbukti hilang. ✔

## 4. Suite

Dijalankan dari `/home/probersama/doni/pm-app-wt/fe` @13b01d5 setelah server saya dimatikan, masih di bawah kunci:

| Suite | Hasil | Log |
|---|---|---|
| `make test-api` | exit 0, 22 paket `ok`. Hitungan (`go test -count=1 -json ./...`): **388 test top-level lulus (428 termasuk subtest), 0 gagal, 1 skip** (`TestSMTPSenderToMailpit`, opt-in `MAILPIT_SMTP`; jalur Mailpit sungguhan terbukti manual di §3) | `test-api.log`, `test-api.json` |
| `make test-web` | **1.255 / 1.255 lulus** (vitest, 4,9 s) | `test-web.log` |
| `make e2e` (Chromium, next dev, pm_e2e, api +07:00) | **109 passed, 0 failed, 0 flaky** (7,5 menit), exit 0 — termasuk `board.spec` "Done column of more than 50" tanpa `test.fail` dan `filter-race.spec` | `e2e.log` |

## 5. deploy/README.md "Update ke Fase 1.1" (dibaca sebagai operator)

- Checklist 7 langkah berurutan, `$DC` dijelaskan untuk kedua varian dengan peringatan jelas, catat commit, backup ke folder sendiri, cek bentuk data, api dulu lalu web + log + smoke, umumkan reload tab, email uji. Rollback eksplisit (restore backup + kedua image, data sejak update hilang). Bisa diikuti.
- **Shape-check SQL dijalankan persis seperti di README** (kutip `\$` dalam bash) terhadap `pm_rc`, read-only: hasil **`0`** dari 492 baris `status_changed`. Predikatnya juga diuji pada baris sintetis (VALUES, tanpa menulis): baris baik → tidak ditandai; tanpa `from`, uuid rusak, `data` NULL → ditandai. `schema_migrations` = 11, dirty=f; `item_status_history`: create 1.206, move 491, requester 1.
- `admin after-restore` (dipakai di rollback) ada di image Fase 1 (`ec04d9b:api/cmd/api/main.go:60`) ✔. `backup.sh` menghormati `BACKUP_DIR` relatif (dijadikan absolut) ✔; project compose `name: pm-app` cocok dengan default `backup.sh` ✔.
- `deploy/smoke.sh http://localhost:8780`: healthz, Referrer-Policy/Cache-Control `/r/x`, foreign Origin 403, **`/ws` tanpa sesi → 401** ✔; HSTS dan nosniff "FAIL" hanya karena Caddyfile dev tidak memasangnya (header itu milik Caddyfile produksi) — bukan temuan.

## 6. Isu

### Blocking

Tidak ada.

### Non-blocking (urut prioritas; usulan untuk backlog Fase 2)

- **N1 — Biaya render papan besar (skala, bukan kebenaran).** Kolom terbuka tidak dibatasi/divirtualisasi (`web/src/lib/board.ts:36–46` hanya membatasi Done/Dibatalkan; `web/src/components/board/Column.tsx:95` me-mount semua kartu, masing-masing `useSortable` di `Card.tsx:113`). Pada 720 kartu terbuka (CPU host 1×): muat papan 2,1 s dengan long task 1,29 s; centang "Saya" dari papan penuh 200–264 ms (INP); Hapus filter memblok main thread 491–615 ms (hitungan berubah 1,0–1,1 s); drag 250/371 ms long task. Dengan CPU 4×: muat 6,4 s, Hapus filter beku 2–3,3 s. Kriteria spec (unit `filter.test.ts:168–192`) lulus, teks/label di UI 24–72 ms lulus. Papan nyata dengan sebagian besar kartu di Done jauh lebih ringan (perkiraan linear: ±200 kartu terbuka → ±170 ms; perkiraan, tidak diukur). Usulan Fase 2: virtualisasi atau cap+"Tampilkan lainnya" untuk kolom terbuka, dan render filter di transisi yang bisa diinterupsi; ukur ulang dengan skrip `board.mjs`.
- **N2 — Komentar offline menunggu tanpa akhir.** Offline, panel menampilkan "Gagal memuat deskripsi. Coba lagi" untuk deskripsi, tetapi komentar tetap "Memuat komentar…" tanpa error/tombol (`web/src/components/item/Comments.tsx:108`, `loading={!seed.seeded}` di `ItemPanel.tsx:349`). Tidak ada data hilang; pulih saat online.
- **N3 — Target snapshot < 40 % bergantung pada isi deskripsi.** Dengan deskripsi di semua task 32,8 %; di separuh task 48,7 %. Papan hasil impor Trello yang deskripsinya jarang akan hemat lebih sedikit. Bukan regresi (ringkas tidak pernah lebih besar); catat saja di catatan rilis/ledger agar angka T4 tidak dibaca sebagai jaminan umum.
- **N4 — README "Update ke Fase 1.1" langkah 5 memakai `git pull` tanpa menyebut branch/commit.** Produksi berjalan di Fase 1; `git pull` hanya membawa Fase 1.1 setelah pemilik me-merge ke branch yang dipakai server. Tambahkan satu kalimat ("setelah feat/fase-1-1 di-merge ke main") atau `git checkout <tag>`.
- **N5 — Papan phone terfilter: kolom kosong hanya kotak garis putus-putus** (`phone-filtered.png`), tanpa "Tidak ada task yang cocok dengan filter." per kolom. Spec hanya mewajibkan pesan itu bila seluruh hasil kosong; kosmetik.
- **N6 — Lingkungan, bukan produk:** emoji tampil sebagai kotak di Chromium headless VM (font emoji tidak terpasang); HSTS/nosniff "FAIL" di `smoke.sh` lokal karena Caddyfile dev memang tidak memasangnya.

### Klaim sebelumnya yang dicek silang

- Ledger T4 (24,3 %): direproduksi lewat API sungguhan, 32,8 % — lulus, dengan catatan N3.
- Ledger T14/P1–P2 (109/0/0): direproduksi, 109/0/0; P2 (Done terbatas, +07:00) dan P1 (filter tidak hilang) juga lulus manual di build produksi.
- Ledger T7b (bilah tampil ±1,47–1,5 s, hilang 0,84–1,1 s): build produksi 1,58–1,77 s tampil, 0,55–1,34 s hilang — masih ≤ 2 s, margin ±230 ms.

## 7. Pembersihan

- api dan Next milik saya dihentikan (hanya PID saya: api 3786598, next-server 3734278 — diverifikasi lewat cwd/env sebelum kill; proses `node server.js` lain di `/home/probersama/doni/pm-app` tidak disentuh). Port 8781/8782 bebas.
- `DROP DATABASE pm_rc WITH (FORCE)`; email Mailpit ke `*rc.test` dihapus. DB `pm` tidak disentuh; `pm_e2e` hanya lewat `make e2e`; produksi tidak disentuh sama sekali.
- Kunci E2E dilepas 15:06:21 WIB.
- Worktree tetap bersih (`git status` kosong); artefak build `web/.next/` (termasuk `standalone/`) tertinggal di worktree, di-ignore git.
