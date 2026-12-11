# Desain Fase 3: perencanaan dan dokumentasi pm-app

Tanggal: 2026-12-12 · Status: disetujui di depan oleh pemilik (`/kerjakan-semua`, mode otonom). Setiap keputusan yang menggantikan pertanyaan ke pemilik dicatat sebagai **Ruling G1–G60** di §6 (keputusan — alasan — risikonya kalau salah) dan dirujuk di badan dokumen sebagai "(G12)".
Dokumen induk: `docs/superpowers/specs/2026-12-10-pm-app-design.md` (selanjutnya "spec"). Cakupan dan kriteria "Selesai bila": `docs/superpowers/plans/roadmap.md` bagian Fase 3. Fondasi: `docs/superpowers/specs/2026-12-11-fase-2-design.md` (selanjutnya "desain 2") beserta ruling F1–F37 dan fix wave API (kuota unggah, throttle email pemohon, batas per proyek).
Disusun oleh Software Architect dari kode di `feat/fase-3` (= Fase 2 selesai, migrasi terakhir `0023_fase2_hardening`, `events.ProtocolVersion = 3`, web `PROTOCOL_VERSION = 3`).

## Riwayat review

Belum direview. Setiap sub-plan (§9) dibuka dengan review desain bagiannya oleh agen yang cocok: **Backend Architect** (skema, API, worker), **UI Designer** (semua layar dan copy), **Security Architect** (token, webhook, collab), **Realtime Collaboration Engineer** (collab). Temuan yang diterima dicatat di sini dan di bagian yang terkena, dengan nomor ruling baru setelah G60.

## 1. Maksud dan alasan

Fase 2 membuat pm-app bisa dipakai merencanakan sprint. Fase 3 menutup sisa fitur inti Plane (spec §6.1, §9):

1. **Tampilan perencanaan**: Tabel (spreadsheet), Kalender, dan Gantt di atas data yang sudah ada (`start_date`, `due_date`, relasi `blocks`).
2. **Analitik** yang menghormati proyek privat.
3. **Halaman (Pages)**: dokumen tim per proyek yang diedit bersama secara realtime, lewat container baru `collab` (Hocuspocus/Yjs).
4. **Integrasi**: impor CSV Jira dan Linear, token API pribadi, webhook, dan dokumentasi OpenAPI.

Empat hal membuat fase ini lebih berisiko daripada kelihatannya:

1. **Jalur masuk baru selain sesi cookie.** Token API dan endpoint internal collab adalah dua pintu autentikasi baru. Satu kesalahan urutan middleware (misalnya cek Origin dilewati untuk request yang ternyata memakai cookie) membuka CSRF di seluruh API. Karena itu prinsipal harus diputuskan di **satu** middleware, dan setiap rute menyatakan modenya secara eksplisit (§5.8).
2. **Data keluar dari server.** Webhook mengirim isi proyek ke URL yang diketik admin. Tanpa penjaga, ini menjadi SSRF ke jaringan Docker (database, collab) dan kebocoran data pemohon. Payload publik harus dibangun dari daftar kunci yang diizinkan, bukan dari payload event mentah (§5.9).
3. **State yang tidak dimiliki Postgres.** Dokumen Yjs hidup di memori `collab`. "Tanpa karakter hilang setelah restart" dan "koneksi dicabut saat keanggotaan berubah" harus dibuktikan, bukan diasumsikan (§5.6, §5.7).
4. **Log event dipakai pihak ketiga.** `project_events` kini juga sumber webhook dengan kursor tahan lama. Prune, `admin after-restore`, dan rollback ke image Fase 2 (yang tidak mengenal kursor) harus tetap menghasilkan keadaan yang bisa dijelaskan ke penerima (keadaan "gap", §5.9.6).

Aplikasi berjalan di produksi dan di-update per fase. Semua perubahan bentuk data harus aman untuk tab lama dan untuk rollback image api ke Fase 2.

## 2. Sasaran, bukan sasaran, anti-sasaran

**Sasaran**
- Tab Task punya lima tata letak: **Papan · Daftar · Tabel · Kalender · Gantt**, semuanya memakai filter dan view tersimpan yang sama.
- **Tabel** menampilkan 1.200 baris tervirtualisasi dengan edit langsung per sel, lancar di desktop dan bisa dipakai di HP.
- **Kalender** bulanan; task digeser antar-hari untuk mengubah tenggat. Di HP menjadi agenda.
- **Gantt** dengan bar tanggal mulai–tenggat, panah "memblokir", penanda bentrok jadwal, geser dan ubah panjang bar di desktop.
- **Analitik** per proyek dan ringkasan lintas proyek: per kategori, penerima tugas, label; dibuat vs selesai; velocity siklus. Semuanya disaring visibilitas di SQL.
- **Halaman** per proyek, diedit bersama secara realtime, bisa dicari, dengan @mention yang memberi notifikasi.
- **Impor CSV Jira dan Linear** dengan pratinjau dan pemetaan status/anggota, memakai pola dan batas importer Trello.
- **Token API pribadi** (hash, scope baca/tulis, opsional per proyek, `last_used_at`, cabut) dan **webhook** (kursor tahan lama, HMAC, retry, penjaga SSRF, payload publik berversi).
- **Dokumentasi OpenAPI** untuk semua endpoint yang boleh dipakai token.

**Bukan sasaran**
- Auto-scheduling Gantt (menggeser task yang diblokir secara otomatis), baseline, critical path (G8).
- Gambar, tabel, dan embed di Halaman; riwayat versi yang bisa dipulihkan langsung (hanya pratinjau baca, G26); halaman privat di dalam proyek (G19).
- Edit offline Halaman yang bertahan setelah tab ditutup (G21).
- OAuth app, token organisasi, token untuk WebSocket/collab, endpoint admin lewat token (G30).
- Webhook per user atau lintas proyek; webhook masuk (inbound); integrasi GitHub/Slack khusus.
- Impor lewat API Jira/Linear (roadmap Ruling: CSV saja), lampiran dan riwayat lengkap dari sumber impor.
- Dashboard yang bisa dikustom, metrik waktu siklus/lead time, ekspor CSV analitik.
- Lebih dari satu instance api atau collab.

**Anti-sasaran (gagal walaupun berjalan)**
- Request ber-`Authorization: Bearer` yang dilayani dengan sesi cookie, atau request cookie yang lolos tanpa cek Origin.
- Token baca-saja yang bisa menulis, token per proyek yang membaca proyek lain, atau token yang bisa memanggil endpoint admin.
- Webhook yang bisa mengenai alamat privat (termasuk lewat DNS rebinding atau redirect), atau payload webhook yang memuat email pemohon atau aktivitas internal.
- Pengguna yang dikeluarkan dari proyek privat masih bisa membaca atau mengetik di Halaman proyek itu lebih dari 60 detik kemudian.
- Karakter yang diketik hilang karena `collab` di-restart.
- Analitik atau pencarian Halaman yang menghitung atau menampilkan apa pun dari proyek privat ke non-anggota.
- Tabel/Kalender/Gantt yang menampilkan item intake, item arsip, atau keadaan yang berbeda dari Papan untuk filter yang sama.
- Impor yang setengah jadi (sebagian task masuk, sebagian gagal) atau impor ulang yang menggandakan task tanpa peringatan.

## 3. Batasan

Semua batasan Fase 1, 1.1, dan 2 tetap berlaku (desain 2 §3, invarian roadmap). Yang paling sering tersentuh:

- **Satu pintu status.** Edit status dari Tabel, Kalender, atau Gantt lewat `workflow.Move` (web: `useMoveItem` dengan interceptor dialog yang sama). Impor menulis status lewat `items.Insert` (riwayat `source='import'`). Tidak ada `UPDATE … status_id` baru; test pemindai `queries/*.sql` dari Fase 2 tetap hijau.
- **Urutan kunci:** proyek → item/halaman → konfirmasi → kunci advisory per user/inbox. Penyimpanan halaman: proyek → halaman. Tidak ada I/O HTTP keluar di dalam transaksi yang memegang kunci proyek: webhook dikirim di luar transaksi; pemberitahuan ke `collab` dikirim setelah commit (`db.OnCommit` atau `events.Publisher`).
- **Event di transaksi yang sama** (`events.Emit`), dispatcher dibangunkan lewat `db.OnCommit`.
- **Visibilitas di SQL.** Query banyak baris memakai `pm_visible_project_ids` (desain 2 §3), dan sejak 3c lewat pembungkus baru `pm_principal_project_ids(user, token)` yang menambahkan batas proyek token (§5.8.4). Kedua fungsi hanya dipanggil di FROM/JOIN/`IN (SELECT …)`. Test EXPLAIN memastikan keduanya di-inline (tanpa `Function Scan`/`ProjectSet`, `project_members` muncul di rencana).
- **Tanggal WIB dihitung di Go** (`internal/wib`): kalender, overdue, ember analitik, garis "hari ini" Gantt, kedaluwarsa token, dan tanggal impor tanpa zona.
- **Update bergulir:** api dulu, lalu collab, lalu web. **Rollback:** web dulu, lalu collab dimatikan, lalu api ke image Fase 2 tanpa menjalankan `down`.
  - Semua migrasi Fase 3 bersifat menambah, kecuali `0024` yang menghapus kolom yang sudah tidak dibaca kode Fase 2 (desain 2 §5.0.2, ruling butir b) dan `0027` yang melonggarkan `notifications.item_id` menjadi nullable.
  - Image Fase 2 sudah toleran terhadap DB yang lebih baru (Fase 1.1 Task 15). Dampak rollback per fitur ada di §5.0.4 dan harus diuji Reality Checker dengan image `feat/fase-2` terhadap salinan DB `0030`.
  - CHECK baru hanya pada kolom/tabel baru. Migrasi tidak pernah gagal karena data.
  - Rollback ke image Fase 1.1 dari DB Fase 3 **tidak didukung** (`0024` menghapus kolom yang dibaca 1.1). Dicatat di README.
- `httpx.DecodeJSON` menolak field yang tidak dikenal; field request baru hanya dikirim web Fase 3.
- Migrasi Fase 3 bernomor `0024`–`0030` (§5.0.2). Tiap migrasi membawa backfill-nya dan `down` yang berfungsi. `TestMigrateUpDownUp` tetap hijau.
- **Bahasa UI:** sapaan "Anda", istilah status tetap, emoji hanya untuk tipe dan kolom. Ikon baru lucide monokrom: `Table2` (Tabel), `CalendarDays` (Kalender), `GanttChartSquare` (Gantt), `BarChart3` (Analitik), `FileText` (Halaman), `KeyRound` (Token API), `Webhook`, `Upload` (Impor).
- **Lebar acuan UI:** 390 px (HP), 1024 px (laptop kecil/tablet lanskap), 1440 px (desktop). Di HP target sentuh ≥ 44 px, dialog sekunder memakai `Dialog variant="sheet"`, bilah sistem (`--sysbar-h`) tidak menutup footer sheet.
- **Satu instance** api dan satu instance collab (spec §8.1).

## 4. Pendekatan yang dipertimbangkan

### 4.1 Tabel, Kalender, Gantt: komponen sendiri atau pustaka
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Komponen sendiri** di atas store `ProjectSync`, dengan `@tanstack/react-virtual` (±10 KB) untuk virtualisasi baris Tabel dan Gantt. Drag Kalender memakai dnd-kit yang sudah ada; bar Gantt memakai pointer events sendiri. | Gaya A dan token yang ada; edit lewat hook yang sama dengan Papan (`useMoveItem`, `useItemPatch`) sehingga dialog Menunggu Konfirmasi, optimistic update, dan echo `client_mutation_id` berlaku tanpa jembatan. Bundle kecil. | Lebih banyak kode (pola grid ARIA, geometri Gantt) yang harus ditulis dan diuji sendiri. |
| B | AG Grid / FullCalendar / dhtmlx-gantt atau frappe-gantt. | Fitur banyak sejak awal. | AG Grid dan dhtmlx berlisensi komersial/GPL untuk fitur yang dibutuhkan. FullCalendar ±100 KB dan punya sistem drag sendiri yang bentrok dengan dnd-kit. frappe-gantt tidak tervirtualisasi (1.200 baris SVG penuh). Semua harus dijembatani ke store dan dialog workflow, dan di-restyle ke gaya A. |
| C | Satu komponen "timeline" generik untuk Kalender dan Gantt. | Kode bersama. | Interaksi berbeda jauh (grid hari vs sumbu waktu kontinu); abstraksinya lebih rumit daripada dua komponen kecil. |

### 4.2 Sumber angka analitik
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Dihitung saat diminta.** Per proyek: SQL mengambil himpunan item ramping dan baris riwayat dalam rentang (visibilitas di `JOIN`), lalu Go mengagregasi dengan `filter.Match` (evaluator Fase 2) dan ember WIB. Lintas proyek: agregat SQL murni. Velocity memakai perhitungan burndown dan `cycles.ProgressCache`. | Selalu benar, tanpa job; filter view tersimpan bekerja persis seperti di Papan (paritas vektor bersama); visibilitas tidak bisa terlewat karena tidak ada salinan data. | Biaya CPU per permintaan; dibatasi rentang ≤ 366 hari, rate limit, dan `statement_timeout`. |
| B | Snapshot harian oleh job ke tabel agregat. | Baca murah. | Hari ketika api mati hilang; visibilitas per user harus dihitung ulang di atas agregat; tidak bisa memakai filter view. |
| C | Dihitung di browser dari store `ProjectSync`. | Tanpa endpoint. | Store tidak memuat item arsip dan riwayat; tidak ada lintas proyek; tidak bisa dipakai token. |

### 4.3 Penyimpanan Halaman
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih, roadmap)** | **collab memuat dan menyimpan hanya lewat endpoint internal Go** di jaringan privat. Go menulis `pages` (state Yjs, JSON ProseMirror, teks pencarian) dan event `page.updated` dalam satu transaksi. | Satu pemilik data (Go); visibilitas, event, notifikasi mention, dan pencarian di satu tempat; collab tidak punya kredensial DB. | Dua lompatan jaringan per simpan; collab harus menangani api yang sedang restart (retry, dokumen tidak di-unload selama belum tersimpan). |
| B | collab menulis Postgres langsung (`@hocuspocus/extension-database`). | Lebih sederhana di collab. | Kredensial DB di container Node; event dan visibilitas diduplikasi di TypeScript; melanggar "Go-only persistence". |
| C | Go menjadi server Yjs. | Satu bahasa. | Tidak ada pustaka Yjs Go yang matang; menulis ulang protokol sinkronisasi. |

### 4.4 Pencabutan akses collab
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Dorong + periksa ulang berkala.** Go memberi tahu collab setelah commit (`project.members_changed`, `project.updated`, nonaktif/logout, halaman dihapus). collab menanyakan Go user mana yang masih boleh, lalu menutup sisanya. Selain itu collab memeriksa ulang semua koneksi tiap 60 detik. | Biasanya < 2 detik; paling lama 60 detik walaupun satu pemberitahuan hilang. Sama dengan pola `Hub.recheckAccess`. | Satu jalur internal dua arah. |
| B | Hanya umur token (±60 detik) lalu sambung ulang paksa. | Sederhana. | Koneksi WebSocket hidup jauh melewati umur token; memutus semua orang tiap menit merusak pengalaman edit. |
| C | Cek ke Go di setiap pesan update. | Paling ketat. | Satu request per ketikan; collab ikut mati saat api restart. |

### 4.5 Token API: rute yang sama atau router terpisah
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Rute `/api` yang sama**, prinsipal diputuskan sekali di middleware pusat; setiap rute menyatakan modenya (publik, hanya sesi, sesi-atau-token + scope) lewat satu tabel rute token (`server/routes_token.go`) yang juga menjadi sumber kebenaran OpenAPI. | Tidak ada handler ganda; test bisa menelusuri semua rute chi dan membuktikan setiap rute di luar tabel menolak token. | Middleware pusat menyentuh semua request; harus diuji dengan matriks. |
| B | Router `/api/v1` terpisah untuk token. | Permukaan publik terlihat jelas. | Handler ganda atau adapter; dua jalur visibilitas yang bisa berbeda. |

### 4.6 Pengiriman webhook
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih, roadmap)** | **Kursor per webhook di atas `project_events`.** Worker membaca event `seq > last_seq`, memetakan ke payload publik, mengirim, lalu memajukan kursor setelah 2xx. | Tidak ada salinan data; urutan per proyek terjamin; replay setelah gangguan otomatis. Satu tabel kecil. | Prune harus menghormati kursor; antrean macet di satu event (head-of-line) selama retry. |
| B | Outbox per pengiriman (`webhook_deliveries` diisi di transaksi mutasi). | Retry per pesan. | Menulis di setiap transaksi mutasi; payload dibekukan sebelum aturan publik diterapkan; tabel tumbuh cepat. |

### 4.7 Impor CSV
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Diurai di server, dua langkah**: `preview` (tanpa menulis) mengembalikan status, orang, label, jumlah, dan peringatan; `import` menerima CSV yang sama + pemetaan, satu transaksi. | Satu parser Go (kolom berulang Jira, tanggal lokal, kutip multi-baris) diuji dengan fixture; batas diperiksa sebelum alokasi. | File dikirim dua kali (≤ 20 MB, diterima). |
| B | Diurai di browser seperti JSON Trello. | Satu kali kirim. | Butuh parser CSV di web dan di Go (validasi); dua implementasi yang bisa berbeda. |

### 4.8 OpenAPI
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Ditulis tangan** (`api/internal/openapi/openapi.yaml`, OpenAPI 3.1), di-embed, dan dikunci tiga test: daftar path+metode+scope = tabel rute token; setiap respons handler test untuk rute terdokumentasi divalidasi ke skema (`kin-openapi`, dependensi test saja); spesifikasi lolos validator. | Tanpa anotasi di handler, tanpa framework baru; test mencegah dokumen basi. | Menulis skema dengan tangan. |
| B | Anotasi swaggo di handler. | Dekat dengan kode. | Anotasi di ±40 handler, tetap bisa basi (tidak divalidasi ke respons nyata). |
| C | Framework code-first (huma). | Spesifikasi selalu sinkron. | Menulis ulang semua handler. |

### 4.9 Versi protokol
Satu pendekatan yang masuk akal: **`events.ProtocolVersion` naik ke 4** di rilis Fase 3 (web `PROTOCOL_VERSION = 4` di rilis web yang sama), karena snapshot mendapat `pages` dan ada tipe event `page.*`. Tab lama (protokol 3) menampilkan bilah "Versi baru…" dan tetap benar sampai dimuat ulang karena mengabaikan tipe yang tidak dikenal (desain 2 §4.6, satu kenaikan per fase).

## 5. Desain

### 5.0 Fondasi lintas fitur

#### 5.0.1 Urutan dan ketergantungan

| Blok | Isi | Bergantung pada | Migrasi | Sub-plan |
|---|---|---|---|---|
| A | Fondasi 3a: hapus `email_notifications`, layout view baru, indeks analitik, seed data uji diperluas (tanggal, relasi, riwayat 12 bulan) | – | 0024, 0025, 0026 | 3a |
| B | Pengalih tata letak + view tersimpan 5 layout + `useItemPatcher` | A | – | 3a |
| C | Tabel | B | – | 3a |
| D | Kalender | B | – | 3a |
| E | Gantt | B | – | 3a |
| F | Analitik (per proyek + lintas proyek) | A | – | 3a |
| G | Halaman: data, REST, pencarian, notifikasi target generik, protokol 4 | – | 0027 | 3b |
| H | Container `collab` + listener internal Go + deploy | G | – | 3b |
| I | UI Halaman (daftar, editor bersama, riwayat, sampah) | G, H | – | 3b |
| J | Prinsipal terpusat + token API + `pm_principal_project_ids` | – | 0028 | 3c |
| K | OpenAPI + halaman dokumentasi | J | – | 3c |
| L | Webhook (worker, SSRF, payload publik, prune, after-restore) | J (rute sesi-saja), G (payload `page.*`) | 0029 | 3c |
| M | Impor Jira + Linear | – | 0030 | 3c |
| N | E2E menyeluruh, uji beban, uji rollback, Reality Checker | semua | – | tiap sub-plan + akhir |

Tiap blok BE lalu FE. Nomor migrasi tetap seperti di atas walaupun sub-plan dikerjakan paralel (golang-migrate menjalankan menurut nomor; setiap migrasi hanya bergantung pada nomor di bawahnya, pola desain 2 §5.0.1).

#### 5.0.2 Rencana migrasi

| No. | Nama | Isi | `down` |
|---|---|---|---|
| 0024 | `drop_email_notifications` | Hapus trigger `users_email_notifications_sync`, fungsinya, dan kolom `users.email_notifications` (desain 2 §5.0.2). Kode Fase 2 sudah tidak membacanya. | Kolom kembali `NOT NULL DEFAULT true`, backfill `cardinality(email_notify_kinds) > 0`, trigger dibuat lagi. |
| 0025 | `view_layouts` | CHECK `saved_views.layout` diganti menjadi `IN ('board','list','spreadsheet','calendar','gantt')`. | `UPDATE saved_views SET layout='list' WHERE layout NOT IN ('board','list')`, lalu CHECK lama. |
| 0026 | `analytics_indexes` | `item_status_history_closed_idx (project_id, at) WHERE to_category IN ('done','cancelled')`; `work_items_project_created_idx (project_id, created_at) WHERE deleted_at IS NULL`. Builder mengukur EXPLAIN pada seed sebelum menambah indeks lain. | Drop indeks. |
| 0027 | `pages` | Tabel `pages`, `page_revisions`, `page_mention_log`; `notifications.item_id` menjadi nullable, kolom `notifications.page_id`, CHECK target (§5.6.1). Indeks GIN dan trigram halaman. | Hapus notifikasi ber-`page_id`, `item_id` kembali `NOT NULL`, drop tabel. |
| 0028 | `api_tokens` | Tabel `api_tokens`, `api_token_projects`; fungsi `pm_principal_project_ids(uuid, uuid)` (§5.8.4). | Drop fungsi dan tabel. |
| 0029 | `webhooks` | Tabel `webhooks`, `webhook_deliveries` (§5.9.2). | Drop tabel. |
| 0030 | `import_refs` | `work_items.import_source text NULL CHECK IN ('jira','linear','trello')`, `work_items.import_ref text NULL`, CHECK `(import_source IS NULL) = (import_ref IS NULL)`, indeks unik parsial `(project_id, import_source, import_ref) WHERE import_ref IS NOT NULL`. | Drop indeks dan kolom. |

Semua `CREATE INDEX` biasa (bukan `CONCURRENTLY`): tabel berukuran puluhan ribu baris, kunci berlangsung hitungan detik saat api start. Test `TestFase3MigrationsOnLiveData` (DB uji dengan data Fase 2 berisi notifikasi, view, item) menjalankan up → down → up tanpa kehilangan baris Fase 2.

#### 5.0.3 Protokol 4, snapshot, dan event baru

- `events.ProtocolVersion = 4`; web `PROTOCOL_VERSION = 4`. Kenaikan dilakukan di tugas pertama blok G bersama dua test-nya (pola F9/F16): api melapor 4 sejak tugas itu, dan tugas web pertama 3b menaikkan web ke 4 sebelum E2E apa pun berjalan di `feat/fase-3`.
- **Snapshot** (`projects.Snapshot`) mendapat `pages`: DTO metadata halaman yang tidak terhapus (§5.6.2), tanpa isi. Diambil dalam transaksi REPEATABLE READ yang sama. Query daftar halaman memakai kolom eksplisit tanpa `ydoc_state`/`content`/`content_text` (test seperti `lean_test.go`).
- **Tipe event baru:** `page.created`, `page.updated`, `page.deleted` (payload `{"id"}`), `page.restored` (payload DTO metadata). `page.updated` membawa DTO metadata ditambah `fields`: daftar `"title"`, `"parent"`, `"order"`, `"content"` yang berubah.
- **Tidak menjadi event proyek:** token API, konfigurasi webhook, view pribadi (sudah), dan isi halaman (isi hanya lewat collab). Konfigurasi webhook sengaja tidak pernah ditulis ke `project_events`, supaya URL dan status webhook tidak terkirim ke anggota lain maupun ke webhook itu sendiri.
- **Tabel, Kalender, Gantt, Analitik tidak menambah event.** Ketiganya membaca `items`, `relations`, `statuses`, `cycles`, `modules` yang sudah ada di store.
- `ProjectSync` (web `src/lib/sync/ProjectSync.ts`):
  - `SyncState.pages: Map<string, PageMeta>` dan `fase3: boolean` (= `snapshot.protocol >= 4`);
  - `page.created`/`page.restored`/`page.updated` → `pages.set` dengan penjaga versi (versi event ≤ versi lokal diabaikan) dan tombstone `deletedPages` seperti `deletedItems`;
  - `page.deleted` → hapus dan simpan tombstone;
  - toast realtime tidak muncul untuk `page.updated` dengan `fields` hanya `["content"]` (penyimpanan otomatis setiap beberapa detik); judul baru dan halaman baru memakai toast biasa.

#### 5.0.4 Keamanan tab lama dan rollback

| Perubahan | Tab lama (protokol 3) terhadap api Fase 3 | api di-rollback ke image Fase 2 (DB sudah 0030) |
|---|---|---|
| Protokol 4, `snapshot.pages`, `page.*` | Bilah "Versi baru…"; event diabaikan | Halaman tidak tersedia (rute 404); isi tetap di DB |
| Layout view `spreadsheet`/`calendar`/`gantt` | `layoutOf` jatuh ke layout bawaan; view itu menampilkan chip "Diubah" (diterima) | api Fase 2 mengembalikan view apa adanya; web Fase 2 jatuh ke layout bawaan |
| Notifikasi halaman (`item_id` NULL) | Daftar Fase 3 memberi `item_id`/`item_key`/`item_title` = `""` (bukan null, G27) sehingga bundle lama tidak crash; tautannya membuka proyek | Query Fase 2 memakai `JOIN work_items … ON w.id = n.item_id` (inner), jadi notifikasi halaman tersembunyi. `MarkAllNotificationsRead` ikut menandainya; tidak berbahaya |
| `users.email_notifications` dihapus (0024) | – | Kode Fase 2 tidak membacanya (desain 2 ruling b). Image 1.1 akan gagal login → rollback ke 1.1 tidak didukung |
| Token API | – | Semua request `Bearer` mendapat 401 dari `RequireUser` Fase 2 (tidak ada cookie). Skrip berhenti selama jendela rollback (README) |
| Webhook | – | Tidak ada pengiriman. `events.Prune` Fase 2 tidak mengenal kursor dan bisa memangkas event yang ditahan. Saat maju lagi, worker mendeteksi kursor < `MinRetainedEventSeq − 1` dan mencatat gap `reason='pruned'` (§5.9.6) |
| `collab` | – | Container dimatikan (`up -d --remove-orphans` dengan compose Fase 2); edit yang belum tersimpan: lihat G21 |
| `work_items.import_*` | – | Diabaikan (sqlc memakai daftar kolom eksplisit) |
| Item hasil impor dengan `created_at` lama | – | Tidak berpengaruh |

**Rekonsiliasi saat maju lagi** (api start dan job `webhook-housekeeping`): deteksi gap webhook; tidak ada perbaikan data lain karena image Fase 2 tidak menulis tabel Fase 3.

#### 5.0.5 Konstanta, job, dan kunci advisory baru

Kunci advisory di rentang `0x706d_00xx`, didaftarkan di `api/internal/jobs/prune.go`:
- `0x706d_0006` `page-housekeeping`, tiap 6 jam: purge halaman terhapus > 30 hari, pangkas `page_revisions` > 30 hari (sisakan minimal satu per halaman), pangkas `page_mention_log` > 1 hari;
- `0x706d_0007` kunci **sesi** pemimpin `webhook-worker`: hanya container yang memegangnya yang mengirim webhook, sehingga dua container yang tumpang tindih saat deploy tidak mengirim ganda;
- `0x706d_0008` `webhook-housekeeping`, tiap 10 menit: cek ulang akses pemilik, deteksi gap, pangkas `webhook_deliveries` (100 terakhir per webhook);
- `0x706d_0015` dua-kunci: batas 20 token aktif per user (dicek di bawah kunci ini, pola `0x706d_0011`).

`events.Prune` diubah untuk menghormati kursor webhook (§5.9.6). Retensi dasar tetap `jobs.EventRetention` 30 hari.

#### 5.0.6 Data uji dan alat ukur

`api/cmd/seedsearch` diperluas menjadi seed "fase3" (tetap hanya ke DB uji, penjaga localhost di paket `search`, F11):
- 1 proyek **1.200 item terbuka** dengan `start_date`/`due_date` tersebar ±90 hari, 300 relasi `blocks`, 150 sub-task;
- 10.000 item total di 10 proyek (3 privat), 60.000 baris `item_status_history` dalam 12 bulan, 12 siklus berakhir;
- 200 halaman dengan teks total 5 MB.

`scripts/perf-board.sh` mendapat mode `--layout spreadsheet|calendar|gantt` untuk gerbang performa §8 (production build, Chromium, CPU throttling 1×).

### 5.1 Tata letak: pengalih dan view tersimpan

**Nilai dan URL** (G2): `view=board|list|spreadsheet|calendar|gantt`. Label UI: **Papan · Daftar · Tabel · Kalender · Gantt**. `layoutOf` (`web/src/lib/views.ts`) menerima kelima nilai; nilai lain jatuh ke bawaan (Daftar di HP, Papan di atasnya). Parameter khusus tata letak:
- Kalender: `cal=YYYY-MM` (bulan yang dilihat; tanpa parameter = bulan ini WIB);
- Gantt: `gz=day|week|month` (bawaan `week`);
- Tabel: tidak ada (kolom yang ditampilkan disimpan per perangkat, G3).

Parameter ini tidak disimpan di view dan tidak dibandingkan oleh `isViewModified`.

**View tersimpan:** `saved_views.layout` menerima lima nilai (0025). `api/internal/views` memperluas validator layout. `SaveViewDialog` menyimpan layout yang sedang dipakai. Filter, urutan (`sort=`), dan `sv=` berlaku sama di kelima tata letak: Tabel memakai urutan; Kalender dan Gantt mengabaikan `sort` (urutan ditentukan tanggal) tanpa membuang parameternya.

**Pengalih** (`web/src/components/board/ViewToggle.tsx` menjadi `LayoutSwitcher`, aria-label "Tata letak"):
- **≥ 1280 px:** segmented control berlabel teks (ikon + kata).
- **768–1279 px:** segmented control ikon saja, nama tetap sebagai nama aksesibel, tooltip berisi nama dan shortcut.
- **< 768 px:** satu tombol 44 px berikon tata letak aktif membuka menu "Tata letak" berisi lima pilihan dengan centang. Gantt di HP berlabel "Gantt (hanya lihat)".

**Shortcut baru** (daftar `G lalu …` di `src/lib/shortcuts.ts`, overlay `?`): G lalu S (Tabel), G lalu K (Kalender), G lalu J (Gantt, "jadwal"), G lalu H (Halaman), G lalu R (Analitik). G lalu B / G lalu L tetap. Palette mendapat perintah yang sama ("Ke Tabel", "Ke Kalender", "Ke Gantt", "Ke Halaman", "Ke Analitik").

**Hook tulis bersama:** `useItemPatcher(sync)` di `web/src/components/item/useItemPatch.ts` mengembalikan `(itemId, patch) => Promise`, berbagi jalur dengan `useItemPatch` (cmid, optimistic patch di `ProjectSync`, `confirm`/`rollback`, pesan error api). Status selalu lewat `useMoveItem` + `useWorkflowDialogs` (dialog Menunggu Konfirmasi, Batalkan, Tutup tanpa konfirmasi tetap muncul).

**Proyek arsip** (`useRouteArchived`): ketiga tata letak baru hanya-baca; kontrol edit tidak dirender, sel tampil sebagai teks.

### 5.2 Tabel (spreadsheet)

**Data:** `state.items` yang lolos `filterItems(spec, matchCtx)` (item di papan saja: tanpa intake, tanpa arsip), diurutkan dengan `sortListRows` (urutan URL `sort=`) atau urutan papan bila tidak ada.

**Kolom** (`web/src/components/sheet/columns.ts`):

| Kolom | Isi | Edit | Urut |
|---|---|---|---|
| Kode | `BIL-142`, tautan ke panel | – (selalu terlihat, beku) | `key` |
| Judul | teks | input teks; Enter simpan, Esc batal | `title` |
| Status | chip status | menu status → `useMoveItem` | `status` |
| Prioritas | chip | menu | `priority` |
| Tipe | emoji + label | menu | – |
| Penerima tugas | tumpukan avatar | combobox banyak pilihan | `assignees` |
| Label | chip | combobox banyak pilihan | – |
| Tanggal mulai | `3 Des` | input tanggal | `start` |
| Tenggat | `DueChip` | input tanggal | `due` |
| Estimasi | angka | input angka 0–100 | `estimate` |
| Siklus | nama | select (aturan desain 2 §5.7: siklus berakhir tidak ditawarkan) | – |
| Modul | chip | multi-select | – |
| Induk | `↳ BIL-140` | – (ubah di panel) | – |
| Lampiran | jumlah | – | – |
| Dibuat / Diperbarui | tanggal relatif | – | `created_at` / `updated_at` |

Bawaan yang terlihat: Kode, Judul, Status, Prioritas, Penerima tugas, Tenggat, Estimasi. Tombol **Kolom** membuka popover centang "Tampilkan kolom" + "Kembalikan bawaan". Pilihan disimpan di `localStorage` per user per proyek (G3).

**Grid dan virtualisasi:**
- `@tanstack/react-virtual` untuk baris (tinggi tetap 40 px desktop, 44 px HP), overscan 10. DOM tidak pernah memuat lebih dari ±60 baris. Kolom tidak divirtualisasi (≤ 15).
- Header lengket; kolom Kode (dan Judul di ≥ 768 px) beku di kiri; gulir horizontal untuk sisanya.
- Pola **ARIA grid**: `role="grid"`, `aria-rowcount` = jumlah baris + 1, `aria-colcount`, setiap baris `aria-rowindex` absolut, sel `role="gridcell"`, roving `tabindex`. Panah memindah fokus sel (dan menggulir virtualizer), Enter/F2 membuka editor, Esc menutup, Tab/Shift+Tab ke sel berikutnya, Home/End awal/akhir baris, Ctrl+Home/End awal/akhir tabel. Space pada sel Kode membuka panel.
- Satu editor terbuka sekaligus. Mengedit tidak memblokir pembaruan realtime baris lain. Bila baris yang sedang diedit berubah dari jarak jauh, draf lokal tetap dipegang sampai disimpan atau dibatalkan; penyimpanan mengirim **hanya** isian itu (spec §8.2, perubahan terakhir menang per isian).
- Perubahan oleh orang lain memakai `flashRemote` pada baris (garis tepi aksen 1,5 detik, spec §6.5).
- Tanpa edit massal, tempel banyak sel, atau isi-ke-bawah di Fase 3 (G4).

**Error:** penyimpanan gagal → sel kembali ke nilai server, pesan api tampil di toast aksi "Perubahan tidak tersimpan: {pesan}" (komponen snackbar Fase 2, bukan toast realtime). 409 `item_archived`/`project_archived` → baris keluar dari tabel lewat event.

**Tata letak per lebar:**
- **1440:** semua kolom bawaan muat tanpa gulir horizontal; toolbar penuh (§5.4 desain 2) + tombol **Kolom** di sebelah pengalih.
- **1024:** Kode + Judul beku (Judul 280 px), sisanya digulir horizontal; tombol **Kolom** ikon saja.
- **390:** hanya Kode (72 px) beku, Judul 200 px, sisanya digulir. Ketuk sel membuka editor dalam `Dialog variant="sheet"` ("Ubah Tenggat · BIL-142"). Tidak ada navigasi panah. Baris 44 px.

**Copy:**

| Keadaan | Teks |
|---|---|
| Memuat | skeleton 12 baris dengan header (tanpa teks) |
| Proyek kosong | komponen `EmptyProject` yang ada |
| Filter tanpa hasil | `NoFilterMatches` yang ada ("Tidak ada task yang cocok dengan filter." + **Hapus filter**) |
| Gagal memuat | keadaan gagal papan yang ada ("Papan tidak bisa dimuat." + **Coba lagi**) |
| Simpan gagal | "Perubahan tidak tersimpan: {pesan api}" |
| Popover kolom | judul "Tampilkan kolom", tombol "Kembalikan bawaan" |
| Pengumuman live region | "Tenggat BIL-142 diubah ke Sel, 22 Des." |

**Anggaran** (§8): 1.200 baris, render pertama ≤ 150 ms setelah snapshot siap; gulir 5 detik tanpa long task > 50 ms; ketik/pilih → nilai baru tampil ≤ 50 ms (optimistic); tersinkron ke browser lain < 1 detik.

### 5.3 Kalender

**Data:** item terfilter yang punya `due_date` di rentang 6 minggu yang terlihat. Item ditempatkan **di tanggal tenggatnya saja** (G5); tanggal mulai tidak dipakai Kalender (bentang ada di Gantt). Minggu mulai Senin (G7), tanggal WIB (`useTodayWIB`).

**Interaksi (desktop/tablet ≥ 768 px):**
- Grid bulan 7 × 6. Header "Desember 2026" + ‹ › + **Hari ini**. Sel hari ini diberi lingkaran aksen; akhir pekan berlatar `--surface-muted`.
- Chip task: emoji tipe, kunci, judul terpotong; task berkategori Selesai/Dibatalkan diredam dengan ✓; task yang lewat tenggat dan belum selesai bertepi `--danger`. Maksimal 3 chip per sel, lalu "+5 lainnya" membuka popover daftar hari itu.
- **Geser** chip ke hari lain (dnd-kit `DndContext`, sensor pointer + keyboard; di layar sentuh tekan lama 250 ms) → `PATCH {due_date}`. Bila tenggat baru jatuh sebelum `start_date`, tanggal mulai ikut bergeser dengan selisih yang sama sehingga durasi tetap (G6); keduanya dikirim dalam satu PATCH. Validasi server tetap (`invalid_dates`).
- **Baki "Tanpa tenggat (12)"** di kanan (≥ 1280 px; di 768–1279 px sebagai tombol yang membuka sheet samping): daftar task terfilter tanpa tenggat (virtualized, maks. 500 ditampilkan + kotak cari). Seret dari baki ke hari → mengisi tenggat. Seret chip ke baki → tenggat dikosongkan (tanggal mulai tetap).
- Alternatif keyboard dan non-seret: menu ⋯ chip "Pindah ke tanggal…" (input tanggal) dan "Hapus tenggat". Klik chip membuka panel task.
- Proyek arsip: tanpa seret, tanpa baki.

**HP (< 768 px):** mode **agenda**: pemilih bulan ringkas di atas (strip minggu yang bisa digeser + ‹ ›), lalu daftar hari yang punya task ("Sel, 22 Des" sebagai header lengket, baris task 44 px). Tanpa seret; ubah tenggat lewat panel. Tombol "Tanpa tenggat (12)" membuka sheet daftar.

**Copy:**

| Keadaan | Teks |
|---|---|
| Bulan tanpa task bertenggat (desktop) | bilah tipis di atas grid: "Tidak ada task bertenggat di bulan ini." |
| Agenda kosong (HP) | "Tidak ada task bertenggat bulan ini." |
| Baki kosong | "Semua task sudah punya tenggat." |
| Memuat | skeleton grid bulan |
| Gagal | sama dengan papan |
| Pengumuman seret | "BIL-142 dipindah ke Sel, 22 Des." / "Tenggat BIL-142 dihapus." |
| Overflow | "+{n} lainnya" (aria-label "{n} task lain pada {tanggal}") |

**Anggaran:** ganti bulan ≤ 100 ms dengan 1.200 item di store; lepas seret → chip di tempat baru ≤ 50 ms; browser lain < 1 detik.

### 5.4 Gantt

**Baris:** item terfilter, urut menurut `start_date` (lalu `due_date`, lalu urutan papan). Sub-task tampil terindentasi tepat di bawah induknya bila induk ikut lolos filter; bila tidak, ia tampil di tingkat atas dengan "↳ BIL-140". Bagian lipat terpisah di bawah: **"Belum dijadwalkan (8)"** untuk item tanpa kedua tanggal, dengan aksi "Jadwalkan" (mengisi mulai = hari ini, tenggat = hari ini + 4 hari kerja; bisa diubah setelahnya).

**Bentuk bar:**
- mulai + tenggat → bar dari awal hari mulai sampai akhir hari tenggat (inklusif);
- hanya tenggat → belah ketupat (milestone) di tanggal tenggat;
- hanya mulai → bar satu hari dengan ujung kanan bergradasi pudar (tooltip "Belum ada tenggat").

Warna bar menurut kategori status (token status yang ada, lulus AA); bar Selesai/Dibatalkan diredam. Label di dalam/di samping bar: kunci + judul.

**Skala:** Hari (32 px/hari), Minggu (14 px/hari, header per minggu), Bulan (4 px/hari, header per bulan). Rentang otomatis = min(mulai) − 7 hari … max(tenggat) + 14 hari, dibatasi 3 tahun. Garis vertikal "Hari ini" (WIB), akhir pekan diarsir di skala Hari/Minggu. Tombol **Hari ini** menggulir ke garis itu.

**Dependensi "memblokir":**
- Untuk setiap relasi `blocks` A → B (A memblokir B) yang **kedua** ujungnya punya bar di baris yang sedang dirender atau melintasi viewport: panah siku dari ujung akhir A ke awal B. Maksimal 500 panah dihitung per frame; sisanya tidak digambar (bilah info "Sebagian panah tidak ditampilkan. Persempit filter.").
- **Bentrok:** B mulai pada atau sebelum tenggat A, dan A belum Selesai/Dibatalkan → panah `--danger` dan lencana pada B "Bentrok: mulai sebelum BIL-140 selesai". Blocker arsip atau Selesai/Dibatalkan tidak pernah dianggap memblokir (F10).
- Tidak ada penjadwalan otomatis (G8). Siklus relasi yang panjang aman karena hanya pasangan yang digambar, tanpa penelusuran graf (desain 2 §5.2).
- **Membuat dependensi** (desktop ≥ 1024 px): seret dari titik di ujung kanan bar A ke bar B → `POST /api/items/{A}/relations {kind:"blocks", item_id:B}` (G10). Error api (`relation_cycle`, `relation_exists`, `too_many_relations`) tampil di snackbar. Menghapus dependensi lewat panel task (bagian Relasi).

**Edit jadwal** (desktop ≥ 1024 px, bukan proyek arsip; G9):
- seret badan bar → geser mulai dan tenggat bersama (snap per hari);
- seret tepi kiri/kanan → ubah mulai/tenggat; panjang minimal 1 hari;
- satu `PATCH {start_date, due_date}` saat dilepas; selama menyeret hanya pratinjau lokal;
- keyboard: bar bisa difokus; ←/→ geser satu hari, Shift+←/→ ubah tenggat, Alt+←/→ ubah mulai; perubahan dikirim 600 ms setelah tombol terakhir; live region mengumumkan "BIL-142: 15–22 Des".

**Tata letak per lebar:**
- **1440:** panel kiri 320 px (kunci, judul, penerima tugas) + linimasa; skala bawaan Minggu.
- **1024:** panel kiri 240 px (kunci + judul); skala bawaan Minggu.
- **390:** hanya lihat. Panel kiri 120 px (kunci saja), linimasa digulir horizontal, baris 44 px, ketuk bar membuka panel. Bilah info: "Ubah jadwal dengan menggeser bar tersedia di layar lebar."

**Virtualisasi:** baris lewat `@tanstack/react-virtual` (panel kiri dan linimasa berbagi satu virtualizer vertikal); SVG linimasa hanya menggambar baris terlihat + overscan. Geometri (posisi bar, jalur panah) dihitung di `web/src/lib/gantt.ts` (fungsi murni, diuji Vitest).

**Copy:**

| Keadaan | Teks |
|---|---|
| Tidak ada task berjadwal | "Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat, atau pakai "Jadwalkan" di bawah." |
| Filter tanpa hasil | `NoFilterMatches` |
| Memuat | skeleton 10 baris bar |
| Gagal | sama dengan papan |
| Skala | "Hari · Minggu · Bulan" (radiogroup, aria-label "Skala") |
| Tooltip bar | "BIL-142 · Sen 15 Des – Sel 22 Des · 8 hari" |
| Dependensi dibuat | "BIL-140 sekarang memblokir BIL-142." |

**Anggaran:** 1.200 baris, render pertama ≤ 200 ms; selama menyeret tanpa long task > 50 ms; hitung ulang panah ≤ 10 ms per frame untuk viewport; browser lain < 1 detik.

### 5.5 Analitik

**Paket:** `api/internal/analytics` (handler, query, agregasi). Web: `web/src/app/(app)/p/[key]/analytics/page.tsx`, `web/src/app/(app)/analytics/page.tsx`, komponen di `web/src/components/analytics/` (grafik SVG sendiri seperti `BurndownChart`, warna hanya lewat `var()` token).

**Definisi** (semua tanggal WIB, dihitung di Go; G11–G15):
- **Himpunan item:** item proyek yang tidak terhapus dan bukan intake (`intake_state IS NULL OR = 'accepted'`). Distribusi "saat ini" hanya item di papan (tidak diarsipkan). Seri historis (dibuat, selesai) ikut menghitung item arsip.
- **Terbuka** = kategori bukan `done`/`cancelled` (`awaiting_confirmation` terhitung terbuka, sama dengan burndown).
- **Lewat tenggat** = terbuka dan `due_date` < hari ini WIB.
- **Dibuat** per ember = `work_items.created_at` di ember (item impor memakai tanggal aslinya, G46).
- **Selesai** per ember = jumlah **transisi masuk** kategori `done` dari kategori lain menurut `item_status_history`, tanpa baris `source='reassign'` (F27/F30). Task yang dibuka lagi lalu selesai lagi terhitung dua kali. **Dibatalkan** dihitung sebagai seri sendiri.
- **Velocity:** untuk 6 siklus terakhir yang sudah berakhir: `committed` = cakupan pada akhir hari pertama (sama dengan titik awal garis ideal burndown), `completed` = bobot item dalam cakupan yang berkategori **`done`** pada T(hari terakhir). Berbeda dari burndown, Dibatalkan **tidak** dihitung selesai di velocity (G12). Metrik poin bila ada item berpoin, selain itu jumlah task. `average_last_3` = rata-rata `completed` 3 siklus terakhir. Memakai `cycles.ProgressCache` untuk siklus berakhir.
- **Filter:** analitik proyek menerima spesifikasi filter v1 (`filter=` JSON ter-encode, atau `sv=<savedViewId>`). Item disaring dengan `filter.Match` yang sama dengan Papan (vektor `cases.json` tetap jadi penjamin paritas). `intake_states` di spesifikasi diabaikan.

**API:**

`GET /api/projects/{id}/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD&bucket=day|week&filter=…|sv=…`
- `from`/`to` bawaan 90 hari terakhir sampai hari ini; rentang ≤ 366 hari, `from` ≤ `to` → selain itu 422 `invalid_range` "Rentang maksimal 366 hari."
- `bucket` bawaan `week` (Senin–Minggu) bila rentang > 31 hari, selain itu `day`.
- Respons:

```json
{
  "range": {"from": "2026-09-14", "to": "2026-12-12", "bucket": "week"},
  "generated_at": "2026-12-12T03:04:05Z",
  "totals": {"open": 120, "overdue": 7, "created": 60, "done": 45, "cancelled": 4},
  "by_category": [{"category": "started", "count": 30}],
  "by_status": [{"status_id": "…", "name": "In Progress", "category": "started", "count": 30}],
  "by_assignee": [{"user_id": "…|null", "name": "Budi|Tanpa penerima", "open": 12, "open_points": 20, "done": 5}],
  "by_label": [{"label_id": "…", "name": "backend", "color": "#1760b8", "open": 4}],
  "created_vs_done": [{"start": "2026-11-30", "created": 5, "done": 3, "cancelled": 1}],
  "velocity": {"metric": "points", "cycles": [{"id": "…", "name": "Sprint 12", "start_date": "…", "end_date": "…", "committed": 30, "completed": 22}], "average_last_3": 20}
}
```

`GET /api/analytics/overview?from&to` (lintas proyek):
- `{"range", "generated_at", "totals": {…}, "projects": [{"id","key","name","emoji","open","overdue","created","done"}]}`, satu baris per proyek yang terlihat dan tidak diarsipkan, urut `open DESC`.
- Satu query agregat SQL dengan `JOIN pm_principal_project_ids($user, $token) v` (sebelum 3c: `pm_visible_project_ids`).

**Implementasi query:** per proyek, satu transaksi REPEATABLE READ dengan `SET LOCAL statement_timeout = '5s'`:
1. `projects.Require` (404 untuk proyek tersembunyi; token di luar proyeknya → 403, §5.8);
2. item ramping proyek (kolom seperti `ListProjectItems` + `archived_at`, `created_at`), status, label, penerima tugas;
3. baris `item_status_history` proyek dengan `at` dalam rentang (indeks 0026);
4. agregasi di Go.

Visibilitas proyek tunggal lewat `projects.Require`; endpoint lintas proyek lewat fungsi set-returning di `JOIN`. Test EXPLAIN untuk overview.

**Batas dan kesalahan:** 30 permintaan per menit per user (`httpx.NewRateLimiter`) → 429 `rate_limited`; timeout → 503 `analytics_timeout` "Analitik terlalu lama dihitung. Persempit rentang atau filter."; filter tidak sah → 422 `invalid_filter`; view tidak ada/tidak terlihat → 404 `view_not_found`.

**Tidak realtime** (G13): halaman menampilkan "Diperbarui 10.42 · **Muat ulang**" dan mengambil ulang saat tab kembali difokus bila data > 60 detik.

**UI** (tab baru **Analitik** di header proyek, `/p/[key]/analytics`; tautan sidebar **Analitik** untuk `/analytics`):
- Judul "Analitik". Subjudul: "Ringkasan pekerjaan proyek ini. Task di Intake dan task yang dihapus tidak dihitung."
- Toolbar: rentang "30 hari terakhir · 90 hari (bawaan) · 180 hari · 12 bulan · Pilih tanggal…", ember "Per hari | Per minggu", dropdown **Tampilan** (view tersimpan) dan tombol Filter yang sama dengan tab Task.
- Kartu angka: "Terbuka 120 · Lewat tenggat 7 · Dibuat 60 · Selesai 45".
- Grafik (masing-masing punya judul, ringkasan teks di atas grafik, dan tombol "Lihat sebagai tabel"):
  - "Task per kategori" (bar horizontal, label nilai langsung di bar);
  - "Task terbuka per penerima tugas" (bar horizontal, maks. 15 + "Lainnya");
  - "Task terbuka per label" (maks. 15 + "Lainnya");
  - "Dibuat vs selesai" (kolom berpasangan per ember; Dibatalkan sebagai garis tipis);
  - "Velocity siklus" (kolom committed/completed per siklus + garis putus-putus rata-rata; catatan "Dibatalkan tidak dihitung selesai.").
- Tooltip bisa digerakkan keyboard (←/→ setelah grafik difokus), pola `BurndownChart`.
- Halaman lintas proyek `/analytics`: judul "Analitik semua proyek", subjudul "Hanya proyek yang bisa Anda lihat.", kartu angka total, tabel proyek (Proyek · Terbuka · Lewat tenggat · Dibuat · Selesai) yang bisa diurutkan, klik baris → analitik proyek.

**Tata letak per lebar:** 1440 grid 2 kolom; 1024 grid 2 kolom (kartu lebih sempit, label sumbu dijarangkan); 390 satu kolom, grafik tinggi 200 px, tabel bisa digeser, toolbar rentang menjadi select.

**Copy keadaan:**

| Keadaan | Teks |
|---|---|
| Memuat | skeleton kartu angka + 5 kartu grafik |
| Kosong (proyek tanpa task) | "Belum ada task untuk dianalisis." |
| Rentang tanpa data (per grafik) | "Belum ada data untuk rentang ini." |
| Velocity tanpa siklus berakhir | "Velocity muncul setelah siklus pertama berakhir." |
| Gagal | "Analitik tidak bisa dimuat." + **Coba lagi** |
| Rate limit | pesan api apa adanya |

**Anggaran:** p95 server `GET /api/projects/{id}/analytics` ≤ 300 ms pada proyek 10.000 item / 60.000 baris riwayat, rentang 12 bulan, dengan dan tanpa filter; `GET /api/analytics/overview` ≤ 800 ms pada 10 proyek / 10.000 item. Halaman interaktif ≤ 1 detik setelah navigasi.

### 5.6 Halaman (Pages)

#### 5.6.1 Model data (0027)

**Tabel `pages`:**
- `id uuid PK`, `project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE`;
- `parent_id uuid NULL REFERENCES pages(id) ON DELETE SET NULL` (purge induk tidak pernah gagal karena sub-halaman dari batch lain), CHECK `parent_id <> id`. Satu tingkat (G16): induk tidak boleh punya induk, dicek di Go di bawah kunci proyek;
- `title text NOT NULL DEFAULT ''` (0–200 karakter setelah dipangkas; kosong ditampilkan "Tanpa judul");
- `sort_key text COLLATE "C" NOT NULL` (paket `rank`, urutan per induk);
- `ydoc_state bytea NULL` (state Yjs lengkap, `Y.encodeStateAsUpdate`; NULL = belum pernah diedit);
- `content jsonb NULL` (JSON ProseMirror hasil konversi collab), `content_text text NOT NULL DEFAULT ''` (≤ 512 KiB, `richtext.PlainText`), `content_bytes int NOT NULL DEFAULT 0` (ukuran `ydoc_state`);
- `version bigint NOT NULL DEFAULT 1` (naik pada setiap perubahan metadata **dan** setiap simpan isi), `content_rev bigint NOT NULL DEFAULT 0`;
- `created_by`, `updated_by`, `content_updated_by uuid NULL REFERENCES users(id)`; `created_at`, `updated_at`, `content_updated_at timestamptz`;
- `deleted_at timestamptz NULL`, `deleted_by uuid NULL`, `delete_batch uuid NULL` (halaman dan sub-halamannya yang dihapus bersama);
- `search_vec tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('indonesian', content_text), 'C')) STORED`.

Indeks: `(project_id, parent_id, sort_key, id) WHERE deleted_at IS NULL`; GIN `search_vec`; `gin (title gin_trgm_ops)`; `(deleted_at) WHERE deleted_at IS NOT NULL`. Batas 1.000 halaman hidup per proyek (dicek di bawah kunci proyek) → 409 `too_many_pages` "Maksimal 1000 halaman per proyek."

**Tabel `page_revisions`** (G26): `id`, `page_id` (FK CASCADE), `project_id`, `ydoc_state bytea`, `content jsonb`, `content_text text`, `editor_ids uuid[]`, `created_at`. Indeks `(page_id, created_at DESC)`. Ditulis di transaksi simpan bila revisi terakhir halaman itu lebih tua dari 1 jam. Dipangkas setelah 30 hari (sisakan minimal satu).

**Tabel `page_mention_log`**: `(page_id, user_id) PK`, `notified_at`. Penahan supaya @mention yang diketik, dihapus, lalu diketik lagi tidak mengirim notifikasi berulang (G25).

**Notifikasi target generik:**
- `notifications.item_id` menjadi nullable; kolom baru `page_id uuid NULL REFERENCES pages ON DELETE CASCADE`;
- `CONSTRAINT notifications_target_check CHECK ((item_id IS NULL) <> (page_id IS NULL)) NOT VALID`, lalu `VALIDATE` di migrasi yang sama (semua baris lama punya `item_id`);
- indeks `notifications (page_id) WHERE page_id IS NOT NULL`.

Image Fase 2 hanya menyisipkan dengan `item_id`, jadi CHECK selalu terpenuhi. Paket `notify` Fase 3 memakai `item_id` bertipe nullable di sqlc dan `LEFT JOIN` ke `work_items`/`pages`; visibilitas tetap lewat `pm_visible_project_ids` pada proyek dari target mana pun.

#### 5.6.2 REST

Paket baru `api/internal/pages`. Izin: membaca = bisa melihat proyek (`projects.Require`); menulis = `mutation.RequireWrite` (anggota yang bisa melihat proyek yang tidak diarsipkan). Tidak ada halaman privat di dalam proyek (G19). Halaman proyek tersembunyi selalu menjawab 404 `page_not_found` "Halaman tidak ditemukan." (sama dengan item, G1).

**DTO metadata** `PageMeta`: `{id, project_id, parent_id|null, title, sort_key, version, content_rev, has_content, created_by, created_at, updated_by, updated_at, content_updated_by|null, content_updated_at|null}`.

| Endpoint | Request | Respons | Catatan |
|---|---|---|---|
| `GET /api/projects/{id}/pages` | – | `{pages:[PageMeta]}` | Hidup saja (snapshot juga memuatnya) |
| `GET /api/projects/{id}/pages/trash` | – | `{pages:[PageMeta & {deleted_at, deleted_by}]}` | Terhapus ≤ 30 hari, urut `deleted_at DESC` |
| `POST /api/projects/{id}/pages` | `{title?, parent_id?, after_id?}` | 201 `{page}` | Emit `page.created` |
| `GET /api/pages/{id}` | – | `{page, content: ProseMirror|null, mode: "write"|"read"}` | Untuk mode baca (collab mati), token API, dan tautan pencarian |
| `PATCH /api/pages/{id}` | `{title?, parent_id?, sort_key?}` (Opt) | `{page}` | Perubahan terakhir menang per isian (G17). Emit `page.updated` dengan `fields` |
| `DELETE /api/pages/{id}` | – | 204 | Hapus lunak halaman + sub-halaman (satu `delete_batch`). Hanya pembuat atau admin (G18). Emit `page.deleted` per halaman; Go memberi tahu collab `evict` setelah commit |
| `POST /api/pages/{id}/restore` | – | `{page}` | Memulihkan seluruh `delete_batch`. Penulis mana saja. Bila induk masih terhapus dan bukan satu batch, halaman kembali ke tingkat atas. Emit `page.restored` |
| `POST /api/pages/{id}/collab-token` | – | `{token, expires_at, url:"/collab", document:"page:<id>", mode}` | Hanya sesi (bukan token API). 60 per menit per user |
| `GET /api/pages/{id}/revisions` | – | `{revisions:[{id, created_at, editors:[{id,name}]}]}` | Maks. 100 terbaru |
| `GET /api/page-revisions/{id}` | – | `{revision:{id, page_id, created_at}, content}` | Pratinjau baca saja |

**Kesalahan:**
- 404 `page_not_found` (tidak ada, tersembunyi, atau terhapus untuk endpoint selain `restore`/`trash`);
- 409 `project_archived` (tulis di proyek arsip); 409 `too_many_pages`;
- 422 `invalid_page` "Judul halaman maksimal 200 karakter."; 422 `invalid_parent` dengan pesan per kasus: "Sub-halaman tidak bisa punya sub-halaman.", "Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman.", "Induk harus halaman di proyek yang sama.";
- 403 `forbidden` "Hanya pembuat halaman atau admin yang bisa menghapusnya.";
- 503 `collab_disabled` "Edit bersama belum diaktifkan di server ini." (collab-token tanpa konfigurasi collab, G50).

**Purge:** job `page-housekeeping` menghapus permanen halaman dengan `deleted_at` > 30 hari (CASCADE ke revisi dan notifikasi). Sub-halaman hidup dari induk yang di-purge sudah tidak ada (terhapus satu batch).

#### 5.6.3 Token collab

`POST /api/pages/{id}/collab-token` (sesi saja) di dalam transaksi baca:
1. `projects.Require`; halaman tidak terhapus;
2. `mode = "write"` bila user bisa menulis (proyek tidak diarsipkan), selain itu `"read"`;
3. token = `v1.` + base64url(JSON `{"pid":page,"prj":project,"uid":user,"sid":sessionId,"m":"w"|"r","exp":unix,"jti":acak16}`) + `.` + base64url(HMAC-SHA256(`COLLAB_TOKEN_SECRET`, bagian sebelumnya));
4. `exp` = sekarang + 60 detik.

collab memverifikasi tanda tangan (perbandingan waktu-konstan), `exp` (toleransi 5 detik), dan bahwa `pid` sama dengan nama dokumen yang diminta. Token hanya dipakai saat membuka koneksi; `HocuspocusProvider` memanggil fungsi `token` setiap kali menyambung ulang sehingga selalu mengambil token baru dari Go.

#### 5.6.4 Endpoint internal (Go ↔ collab)

**Listener terpisah** di api: `INTERNAL_HTTP_ADDR` (produksi `172.30.81.2:8790`, alamat api di jaringan `collab`; dev `127.0.0.1:8790`). Router chi sendiri, **tidak** dipasang di `/api`, tidak pernah dirute Caddy, tanpa cek Origin dan tanpa sesi. Setiap request wajib `Authorization: Bearer <COLLAB_INTERNAL_SECRET>` (≥ 32 byte, perbandingan waktu-konstan) → selain itu 401. Body maks. 6 MiB. Kosong `INTERNAL_HTTP_ADDR` = listener mati dan Halaman berjalan dalam mode baca (G50).

| Endpoint | Request | Respons |
|---|---|---|
| `POST /internal/collab/load` | `{page_id}` | 200 `application/octet-stream` (state Yjs; kosong bila belum pernah diedit) + header `X-Page-Project`; 404 tidak ada; 410 `page_deleted` |
| `POST /internal/collab/store` | `{page_id, state_b64, content, editor_ids:[uuid], last_editor_id}` | 200 `{content_rev}`; 410 `page_deleted`; 413 `page_too_large`; 422 `invalid_content` |
| `POST /internal/collab/check` | `{checks:[{page_id, user_ids:[…]}]}` (maks. 500 pasangan) | `{results:[{page_id, users:[{user_id, mode:"write"|"read"|"none"}]}]}` |

**Simpan (`store`)**, satu transaksi:
1. kunci baris proyek (`LockProject`, tanpa gerbang arsip, G24), lalu kunci baris halaman; halaman terhapus → 410;
2. validasi: `state` ≤ 2 MiB (G22) → 413; `content` lolos `richtext.ValidatePageDoc` (baru: batas 2 MiB, kedalaman 64, objek JSON dengan `type`) → 422; teks diambil `richtext.PlainText` lalu dipotong ke 512 KiB;
3. `UPDATE pages SET ydoc_state, content, content_text, content_bytes, content_rev = content_rev + 1, version = version + 1, content_updated_by = last_editor_id, content_updated_at = now()`;
4. revisi per jam (§5.6.1);
5. notifikasi mention (§5.6.6);
6. `events.Emit` `page.updated` `{…PageMeta, fields:["content"]}`;
7. setelah commit: dispatcher dibangunkan.

`editor_ids` dan `last_editor_id` berasal dari konteks koneksi collab (user yang mengirim update sejak simpan terakhir); Go hanya memakainya untuk atribusi dan mention, bukan untuk izin.

**Arah Go → collab** (listener internal collab, produksi `172.30.81.3:1235`, rahasia yang sama):
- `POST /internal/recheck {project_id}`: collab mengumpulkan koneksi halaman proyek itu, memanggil `/internal/collab/check`, menutup koneksi yang `mode`-nya turun (write→read atau →none) dengan kode 4403;
- `POST /internal/disconnect {user_id}` atau `{session_id}`: menutup koneksi user (nonaktif, reset password) atau satu sesi (logout);
- `POST /internal/evict {page_id}`: menutup semua koneksi halaman itu dan membuang dokumen dari memori **tanpa** menyimpan (halaman dihapus).

Pemicunya di Go:
- paket baru `api/internal/collab`, tipe `Notifier` dengan antrean ber-buffer 1.024 dan satu goroutine pengirim (timeout 3 detik per panggilan, gagal dicatat log; periksa ulang 60 detik menutup celahnya);
- `Notifier` mengimplementasikan `events.Publisher`: `PublishProject` bereaksi pada `project.members_changed`, `project.updated` (privat/arsip), dan `page.deleted`. `cmd/api/main.go` memasang `events.MultiPublisher{hub, collabNotifier}` sebagai publisher dispatcher;
- `members.Disconnector` dan `auth.SessionDisconnector` di `main.go` menjadi komposit hub + collab.

#### 5.6.5 Pencarian

`GET /api/search` (paket `search`) mendapat array `pages` di respons (G28), diisi dalam transaksi baca yang sama:
- scope `active`: halaman tidak terhapus di proyek tidak diarsipkan; scope `archived`: halaman di proyek arsip; scope `intake`: tidak ada halaman;
- satu statement terpisah dari cabang item: `search_vec @@ tsq` ∪ `title ILIKE` (trigram, q ≥ 3 huruf/angka), `JOIN pm_principal_project_ids($user,$token) v` (sebelum 3c: `pm_visible_project_ids`), `LIMIT 5`;
- `{pages:[{page:{id, title, project_id}, project:{id,key,name,emoji}, match:"title"|"content", snippet:[{text,hit}]|null}]}`; cuplikan `ts_headline` dibatasi 8.192 karakter (pola `headlineMaxChars`), tidak pernah HTML.

Palette menampilkan grup **"Halaman"** di bawah "Task". Isi baru dapat dicari setelah simpan berikutnya (≤ 10 detik setelah berhenti mengetik).

#### 5.6.6 Mention dan notifikasi

- Saat `store`, Go membandingkan `richtext.ExtractMentions` isi baru dengan isi lama. Untuk setiap user yang **baru** disebut, bisa melihat proyek, aktif, bukan `last_editor_id`, dan tidak ada di `page_mention_log` dalam 10 menit terakhir: notifikasi `page_mentioned` (aktor = `last_editor_id`, G25) dan baris log diperbarui.
- Preferensi email memakai jenis `mentioned` yang sudah ada (`email_notify_kinds`).
- **DTO notifikasi** (`notify.Notification`) mendapat `target: "item"|"page"`, `page_id`, `page_title`. Untuk notifikasi halaman, `item_id`/`item_key`/`item_title` = `""` (G27). `project_key` selalu terisi.
- Inbox (`web/src/app/(app)/inbox/page.tsx`, `src/lib/inbox.ts`): ikon `FileText`, teks "Budi menyebut Anda di halaman "Rencana Rilis 2.4"", tautan `/p/BIL/pages/<id>`. Pengelompokan per task menjadi per target.
- Email: subjek "{Budi} menyebut Anda di halaman "{judul}"", tautan ke halaman, cuplikan 200 karakter sekitar mention.

#### 5.6.7 Server collab

Direktori baru `collab/` (Node 22, TypeScript, `@hocuspocus/server`, `yjs`, `y-prosemirror`; tanpa akses DB):
- **Konfigurasi:** `PORT=1234` (WebSocket publik di belakang Caddy `/collab`), `INTERNAL_PORT=1235`, `INTERNAL_BIND`, `API_INTERNAL_URL`, `COLLAB_TOKEN_SECRET`, `COLLAB_INTERNAL_SECRET`, `BASE_URL`. Start gagal bila rahasia < 32 byte atau masih placeholder `ganti-`.
- **onConnect/onUpgrade:** header `Origin` wajib sama dengan `BASE_URL` (pencegah cross-site WebSocket hijacking); maks. 10 koneksi per user, 500 per proses; pesan maks. 1 MiB.
- **onAuthenticate:** verifikasi token (§5.6.3). Mode `r` → `connection.readOnly = true`. Konteks `{userId, sessionId, projectId, pageId, mode}`.
- **Muat:** `onLoadDocument` → `POST /internal/collab/load`; 410/404 → tolak koneksi (4404).
- **Simpan:** `onStoreDocument` dengan `debounce: 2000`, `maxDebounce: 10000` (G21). Konversi `yDocToProsemirrorJSON(doc, "default")` (tanpa skema). Kirim `store` dengan `editor_ids` yang dikumpulkan dari `onChange` sejak simpan terakhir.
  - Gagal karena api tidak terjangkau/5xx → coba lagi tiap 5 detik tanpa batas selama dokumen dimuat; dokumen **tidak** di-unload selama ada perubahan yang belum tersimpan, walaupun koneksi terakhir sudah tutup.
  - 413 `page_too_large` → dokumen ditandai penuh, pesan stateless `{"type":"page_full"}` ke klien, update berikutnya ditolak (`beforeHandleMessage`).
  - 410 → dokumen dibuang.
- **Periksa ulang** tiap 60 detik: semua pasangan (halaman, user) yang terhubung dikirim ke `/internal/collab/check` (dipecah per 500); koneksi `none` ditutup 4403, `read` pada koneksi tulis ditutup 4403 (klien menyambung ulang dengan token baru mode baca).
- **SIGTERM:** berhenti menerima koneksi baru, `server.destroy()` memaksa simpan semua dokumen yang belum tersimpan (tanpa debounce), menunggu jawaban Go maks. 20 detik, lalu keluar. `stop_grace_period: 30s`.
- **Health:** `GET /healthz` di port internal (200 bila server hidup; tidak memanggil api).
- **Log:** tidak pernah mencatat token, isi dokumen, atau URL dengan query.
- **Test** (Vitest): verifikasi token (tanda tangan salah, kedaluwarsa, dokumen lain), retry simpan saat api mati, dokumen tidak di-unload selama belum tersimpan, recheck menutup koneksi, flush saat SIGTERM.

#### 5.6.8 Skema editor halaman

TipTap v3 di web (`web/src/components/pages/PageEditor.tsx`) dengan `StarterKit` (paragraf, heading 1–3, daftar berpoin/bernomor, kutipan, blok kode, garis, hard break, tebal/miring/coret/kode/tautan), `Mention` (anggota proyek), daftar tugas (task list), `Collaboration` + `CollaborationCaret` (`@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret`), `@hocuspocus/provider`. Tanpa gambar, tabel, embed (G20). Tautan hanya `http`, `https`, `mailto` (`isAllowedUri`). `richtext.ValidatePageDoc` menerima node/mark di atas; node yang tidak dikenal tetap disimpan (agar simpan tidak pernah kehilangan isi) tetapi dirender TipTap sebagai teks saja dan tidak ikut teks pencarian.

#### 5.6.9 UI Halaman

**Header proyek:** tab baru **Halaman** (`/p/[key]/pages`) dan **Analitik** (`/p/[key]/analytics`). Urutan tab: Task · Siklus · Modul · Halaman · Analitik · Intake · Arsip (`web/src/components/project/ProjectTabs.tsx`). Di HP tetap baris chip yang bisa digeser. Tab Halaman disembunyikan bila `fase3` false (protokol < 4). Tab Analitik tidak bergantung pada protokol (3a bisa dirilis sebelum 3b); terhadap api tanpa endpoint analitik, halamannya menampilkan keadaan gagal.

**Daftar `/p/[key]/pages`:**
- Judul "Halaman". Subjudul: "Catatan rapat, spesifikasi, dan panduan tim. Diedit bersama secara langsung."
- Tombol **Halaman baru** (membuat "Tanpa judul" lalu membuka editor dengan fokus di judul). Kotak "Cari halaman" (menyaring judul di store, instan).
- Pohon satu tingkat: baris halaman (ikon `FileText`, judul, "Diubah 2 jam lalu oleh Budi"), sub-halaman terindentasi dan bisa dilipat. Seret untuk mengurutkan (dnd-kit sortable; di HP tombol ↑/↓ 44 px di menu ⋯). Menu ⋯: **Sub-halaman baru** · **Pindahkan ke…** · **Hapus**.
- Tautan "Sampah (3)" di bawah daftar bila ada.
- Baris halaman yang sedang dibuka orang lain menampilkan tumpukan avatar kecil. Sumbernya presence proyek yang sudah ada, bukan collab: pesan dan frame `presence` mendapat kunci opsional `page_id` di samping `item_id` (`api/internal/realtime/presence.go`, `protocol.go`), dan web mengirimnya selama editor halaman terbuka (G29). Server memvalidasi `page_id` milik proyek yang sama, seperti `item_id` (selain itu `error bad_request`). Tab lama mengabaikan kunci itu.

**Editor `/p/[key]/pages/[id]`:**
- Kolom baca 760 px di tengah (desktop), selebar layar dengan margin 16 px di HP.
- Remah: "Halaman › {induk} › {judul}".
- Judul: input besar (24 px, tebal), placeholder "Tanpa judul", disimpan 600 ms setelah berhenti mengetik lewat `PATCH`.
- Bilah status di kanan atas (live region `aria-live="polite"`, hanya mengumumkan perubahan keadaan, bukan setiap simpan):

| Keadaan | Teks chip |
|---|---|
| tersambung, tersimpan | "Tersimpan" |
| ada perubahan yang belum dikonfirmasi tersimpan | "Menyimpan…" |
| terputus, menyambung ulang | "Menyambung ulang… Perubahan Anda aman di tab ini." |
| mode baca (proyek arsip) | "Hanya baca" |
| collab tidak tersedia/dimatikan | "Mode baca: edit bersama sedang tidak tersedia." |
| halaman penuh | "Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain." |
| akses dicabut (4403 tanpa mode baca) | dialog "Anda tidak lagi punya akses ke halaman ini." + **Kembali ke proyek** |

- "Menyimpan…" diturunkan dari state sinkron provider (`unsyncedChanges`) ditambah konfirmasi `page.updated` dengan `content_rev` baru. Selama ada perubahan belum tersimpan, `beforeunload` meminta konfirmasi browser (G21).
- Avatar orang yang sedang membuka halaman (dari awareness Yjs) dan kursor berwarna dengan nama (`CollaborationCaret`, warna dari palet avatar).
- Toolbar format: lengket di atas editor (desktop); di HP bilah di atas keyboard (`visualViewport`), tombol 44 px: Tebal, Miring, Judul, Daftar, Daftar tugas, Kode, Tautan.
- Placeholder isi: "Mulai menulis… Ketik @ untuk menyebut anggota tim."
- Menu ⋯ halaman: **Riwayat** · **Salin tautan** · **Hapus halaman**.
- **Riwayat:** sheet samping (desktop) / sheet penuh (HP): daftar "Sel 15 Des, 14.00 · Budi, Sari"; klik → pratinjau baca + **Salin isi sebagai teks**. Catatan: "Riwayat disimpan per jam selama 30 hari. Untuk mengembalikan isi, salin bagian yang dibutuhkan."
- **Hapus:** dialog "Hapus halaman "{judul}"?" — "Halaman dan {n} sub-halamannya dipindah ke Sampah dan bisa dipulihkan selama 30 hari." — **Batal** / **Hapus**. Setelahnya snackbar "Halaman dihapus." + **Urungkan** (memanggil `restore`).
- **Sampah** (`/p/[key]/pages/trash`): baris judul, "Dihapus 3 Des oleh Budi", **Pulihkan**. Kosong: "Sampah kosong."
- Halaman dibuka orang lain lalu dihapus: dialog "Halaman ini sudah dihapus." + **Kembali ke daftar** (dari `page.deleted` atau 4404).

**Tata letak per lebar:**
- **1440:** daftar halaman sebagai sidebar kiri 280 px di dalam tab Halaman (pohon), editor di kanan (kolom 760 px).
- **1024:** daftar sebagai drawer yang dibuka tombol "Daftar halaman"; editor penuh.
- **390:** daftar dan editor dua layar terpisah; toolbar format di atas keyboard; avatar dibatasi 3 + "+2".

**Copy keadaan:**

| Keadaan | Teks |
|---|---|
| Daftar memuat | skeleton 6 baris |
| Daftar kosong | "Belum ada halaman. Tulis catatan rapat, spesifikasi, atau panduan tim di sini." + **Halaman baru** |
| Cari tanpa hasil | "Tidak ada halaman berjudul "{q}". Cari isi halaman lewat Ctrl K." |
| Daftar gagal | "Halaman tidak bisa dimuat." + **Coba lagi** |
| Editor memuat | skeleton judul + 5 baris teks |
| Editor gagal (REST) | "Halaman tidak bisa dibuka." + **Coba lagi** |
| Halaman tidak ada/tersembunyi | "Halaman tidak ditemukan." |

**Anggaran:** ketikan muncul di browser lain ≤ 300 ms p95 (jaringan kantor); restart collab → tersambung lagi ≤ 5 detik dengan backoff provider (awal 500 ms, maks. 4 detik); isi baru dapat dicari ≤ 15 detik setelah berhenti mengetik; membuka halaman 50 KB → editor siap ≤ 1 detik.

### 5.7 Deploy collab

**Compose** (`compose.prod.yml`):
- Service baru `collab`: `build: ./collab`, `restart: unless-stopped`, `mem_limit: 512m`, `<<: *hardening`, `read_only: true` + `tmpfs: /tmp`, `stop_grace_period: 30s`, healthcheck `node dist/healthcheck.js` (memanggil `/healthz` internal), `logging: *logging`.
- Jaringan baru `collab` (`internal: true`, subnet `172.30.81.0/24`): api `ipv4_address: 172.30.81.2`, collab `172.30.81.3`. collab juga di `frontend` (supaya Caddy menjangkau port 1234), tidak di `backend` (tidak bisa menjangkau DB).
- Env api: `INTERNAL_HTTP_ADDR=172.30.81.2:8790`, `COLLAB_INTERNAL_URL=http://172.30.81.3:1235`, `COLLAB_TOKEN_SECRET`, `COLLAB_INTERNAL_SECRET`, `WEBHOOK_ALLOW_HOSTS` (§5.9.4).
- Env collab: `INTERNAL_BIND=172.30.81.3`, `API_INTERNAL_URL=http://172.30.81.2:8790`, rahasia yang sama, `BASE_URL`.
- `config.Load` (api): bila salah satu dari `INTERNAL_HTTP_ADDR`/`COLLAB_INTERNAL_URL` diisi, keduanya dan kedua rahasia wajib (≥ 32 byte, bukan placeholder); bila semuanya kosong, Halaman mode baca (G50).
- `compose.behind-proxy.yml`: tanpa perubahan (collab tidak punya port host).

**Caddy** (`deploy/Caddyfile`, `deploy/Caddyfile.behind-proxy`, `deploy/Caddyfile.dev`): `handle /collab* { reverse_proxy collab:1234 { flush_interval -1 } }` (dev: `127.0.0.1:8783`). Filter log yang menghapus URI tetap berlaku (token tidak lewat URL: Hocuspocus mengirim token di pesan pertama WebSocket, bukan query).

**nginx host** (`deploy/nginx-behind-proxy.conf.example`): `location /collab { proxy_pass …; proxy_read_timeout 3600s; proxy_send_timeout 3600s; }` seperti `/ws`.

**`.env.example`:** `COLLAB_TOKEN_SECRET=ganti-…`, `COLLAB_INTERNAL_SECRET=ganti-…` dengan perintah `openssl rand -hex 32`; `WEBHOOK_ALLOW_HOSTS=` kosong.

**`deploy/smoke.sh`:** upgrade `/collab` tanpa token ditutup (bukan 502); `GET /api/openapi.json` tanpa auth → 401.

**Backup:** tidak berubah. Isi halaman ada di Postgres (`pg_dump`); collab tidak punya volume.

**Dev/E2E:** `make collab` (port 8783 publik, 8784 internal; api internal 8790), `make test-collab`; `make e2e` menyalakan collab bersama api dan web (env sama seperti `E2E_API_ENV`). Test E2E restart memakai perintah yang mematikan proses collab E2E lalu menyalakannya lagi (helper di `web/e2e/helpers.ts`).

**README** (`deploy/README.md`, bagian "Update ke Fase 3"): rahasia baru di `.env`, `up -d --build` membangun collab, restart collab aman (`$DC restart collab`: edit tidak hilang selama tab tetap terbuka), urutan rollback (web → `$DC stop collab` → api), dan degradasi yang diterima (§5.0.4).

### 5.8 Token API dan prinsipal terpusat

#### 5.8.1 Model data (0028)

**Tabel `api_tokens`:**
- `id uuid PK`, `user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE`;
- `name text NOT NULL` (1–60 karakter);
- `token_hash bytea NOT NULL UNIQUE` (SHA-256 dari string token lengkap, `token.Hash`), `token_prefix text NOT NULL` (`pm_` + 6 karakter pertama, untuk dikenali di UI);
- `scope text NOT NULL CHECK (scope IN ('read','write'))` (tulis mencakup baca);
- `all_projects boolean NOT NULL`;
- `expires_at timestamptz NULL`, `last_used_at timestamptz NULL`, `last_used_ip inet NULL`;
- `created_at`, `revoked_at timestamptz NULL`, `revoked_by uuid NULL`, `revoke_reason text NULL CHECK IN ('user','admin','password','deactivated')`.
- Indeks `(user_id) WHERE revoked_at IS NULL`.

**Tabel `api_token_projects`:** `(token_id FK CASCADE, project_id FK projects CASCADE) PK`. Wajib berisi ≥ 1 baris bila `all_projects = false` (dicek di Go saat dibuat). Proyek yang dihapus dari daftar karena CASCADE tidak memperluas token: token per proyek tanpa proyek tersisa tidak bisa membaca apa pun.

**Format token:** `pm_` + 43 karakter base64url (32 byte acak, `token.New`). Hanya hash yang disimpan; nilai mentah ditampilkan sekali.

#### 5.8.2 Middleware prinsipal

Satu middleware baru `auth.Principal(tokens, baseURL)` **menggantikan** `httpx.RequireOrigin` di akar router `/api` (`server/server.go`), setelah `requester.Headers`. Aturannya:

1. **Ada header `Authorization`** (nilai apa pun):
   - harus `Bearer pm_<43 karakter>`, selain itu 401 `invalid_token` "Token tidak valid atau sudah dicabut.";
   - lookup `token_hash` + `JOIN users` (aktif) dengan `revoked_at IS NULL`; tidak ada → 401 `invalid_token`; `expires_at` ≤ sekarang → 401 `token_expired` "Token sudah kedaluwarsa. Buat token baru di Pengaturan.";
   - **cookie tidak pernah dibaca**: middleware menghapus header `Cookie` dari request sebelum meneruskannya, sehingga tidak ada kode hilir yang bisa jatuh ke sesi (tidak pernah campuran);
   - cek Origin **dilewati** hanya di cabang ini, dan hanya setelah token terbukti sah;
   - rate limit 600 request per menit per token (G34) → 429 `rate_limited` + `Retry-After`;
   - token `read` dengan metode selain GET/HEAD → 403 `token_read_only` "Token ini hanya boleh membaca.";
   - `last_used_at`/`last_used_ip` diperbarui paling sering sekali per menit (`UPDATE … WHERE last_used_at IS NULL OR last_used_at < now() - interval '1 minute'`, di luar transaksi handler);
   - konteks mendapat `auth.User` milik pemilik token dengan field baru `Token *auth.TokenGrant` (`json:"-"`: `{ID, Scope, AllProjects, ProjectIDs}`).
2. **Tanpa header `Authorization`:** perilaku hari ini persis: request yang mengubah data wajib `Origin == BASE_URL` (403 `bad_origin`); sesi dibaca oleh `RequireUser` di grup rute.

**Mode rute** (setiap grup rute memakai tepat satu):
- `auth.RequireUser` (hanya sesi): prinsipal token → 403 `token_not_allowed` "Endpoint ini tidak tersedia lewat token API." Ini bawaan untuk semua rute yang ada.
- `auth.RequireUserOrToken(scope)`: hanya untuk rute di tabel `server/routes_token.go` (§5.8.3).
- `auth.NoToken` untuk rute publik (login, logout, undangan, reset password, halaman pemohon `/api/r/*`): prinsipal token → 403 `token_not_allowed`, sehingga rute tanpa sesi tidak pernah berjalan tanpa cek Origin.
- `auth.RequireAdmin` dan `mutation.RequireAdminProject`: `user.Token != nil` → 403 `token_not_allowed` (lapisan kedua; rute admin memang hanya-sesi).
- `/ws` dan `/collab`: hanya cookie/token collab. Header `Authorization` pada upgrade `/ws` → 401.

**Test rute** (`server/routes_token_test.go`): `chi.Walk` atas router lengkap; untuk setiap rute **di luar** tabel token, request dengan token tulis yang sah (pemilik admin, anggota semua proyek) mendapat 403 `token_not_allowed` atau 401 (bukan 2xx/404); untuk setiap rute di tabel, scope yang kurang mendapat 403 `token_read_only`. Test terpisah: request dengan `Authorization: Bearer` sah **dan** cookie sesi admin pada rute hanya-sesi → 403 (cookie diabaikan); request ber-cookie tanpa Origin → 403 `bad_origin`; `Authorization` rusak + cookie sah → 401 (tidak jatuh ke cookie).

#### 5.8.3 Permukaan API untuk token (G30, G31)

Tabel `server/routes_token.go` (metode, pola chi, scope) adalah satu-satunya daftar. OpenAPI (§5.11) harus sama persis dengannya.

| Scope | Endpoint |
|---|---|
| read | `GET /api/projects`, `GET /api/projects/{id}/snapshot`, `GET /api/projects/{id}/members`, `GET /api/items/{id}`, `GET /api/items/lookup`, `GET /api/search`, `GET /api/items/{id}/attachments`, `GET /api/attachments/{id}`, `GET /api/cycles/{id}/burndown`, `GET /api/projects/{id}/progress`, `GET /api/projects/{id}/archived`, `GET /api/projects/{id}/pages`, `GET /api/pages/{id}`, `GET /api/projects/{id}/analytics`, `GET /api/analytics/overview`, `GET /api/openapi.json` |
| write | `POST /api/projects/{id}/items` (termasuk `"intake": true`), `PATCH /api/items/{id}`, `POST /api/items/{id}/move`, `POST /api/items/{id}/comments`, `POST /api/items/{id}/relations`, `DELETE /api/relations/{id}` |

Tidak tersedia lewat token: semua `DELETE` item/komentar/halaman/lampiran, arsip, intake accept/decline, unggah lampiran, view, notifikasi, `/me`, pengaturan, status, label, siklus/modul (tulis), impor, token, webhook, halaman (tulis), collab-token, semua endpoint admin. `POST /api/items/{id}/comments` lewat token dengan `to_requester: true` → 403 `token_not_allowed` (komentar dari skrip tidak pernah dikirim ke pemohon, G31).

#### 5.8.4 Visibilitas dan batas proyek token

- **Satu proyek** (`projects.Require`, `projects.CanView`, `mutation.lockVisible` sehingga juga `RequireWrite`/`RequireItemWrite`): urutannya (a) visibilitas pemilik seperti hari ini → 404 bila tersembunyi; (b) bila `user.Token` membatasi proyek dan proyek tidak ada di daftarnya → 403 `token_project_forbidden` "Token ini tidak berlaku untuk proyek ini." Pemilik memang bisa melihat proyek itu, jadi 403 tidak membocorkan apa pun (G1).
- **Banyak baris:** fungsi baru, inline-able (string `SELECT` tunggal, `LANGUAGE sql STABLE`, tanpa STRICT/SECURITY DEFINER/SET):

  ```sql
  CREATE FUNCTION pm_principal_project_ids(p_user_id uuid, p_token_id uuid) RETURNS TABLE (project_id uuid)
  LANGUAGE sql STABLE AS $$
      SELECT v.project_id FROM pm_visible_project_ids(p_user_id) v
      WHERE p_token_id IS NULL
         OR EXISTS (SELECT 1 FROM api_tokens t
                    WHERE t.id = p_token_id
                      AND (t.all_projects
                           OR EXISTS (SELECT 1 FROM api_token_projects tp
                                      WHERE tp.token_id = t.id AND tp.project_id = v.project_id)))
  $$;
  ```

  Dipakai (sesi mengirim `NULL`) di: `ListViewableProjects`, `search.sql` (item dan halaman), lookup, analytics overview. Daftar notifikasi tetap `pm_visible_project_ids` (rute hanya-sesi). Test EXPLAIN dan test kesetaraan dengan `pm_visible_project_ids` untuk `p_token_id IS NULL`.
- Pemilik kehilangan akses ke proyek → token ikut kehilangan akses (visibilitas dihitung per request, tanpa cache).
- **Aktor:** perubahan lewat token memakai `items.Actor{UserID: pemilik, Label: "{nama} (API)"}` (G36). Aktivitas tampil "Budi (API) memindah BIL-142 ke Review". Notifikasi ke pemilik sendiri tetap tidak dibuat (aturan aksi sendiri).
- Throttle email pemohon per aktor (`MaxRequesterMailPerActor = 100`) berlaku juga untuk aksi lewat token karena aktornya sama.

#### 5.8.5 Kelola token

| Endpoint | Request | Respons | Izin |
|---|---|---|---|
| `GET /api/me/tokens` | – | `{tokens:[TokenDTO]}` (aktif + kedaluwarsa/dicabut ≤ 30 hari) | sesi |
| `POST /api/me/tokens` | `{name, scope, project_ids: [uuid]\|null, expires_in_days: 30\|90\|365\|null}` | 201 `{token: TokenDTO, secret: "pm_…"}` | sesi |
| `DELETE /api/me/tokens/{id}` | – | 204 | sesi, pemilik |
| `GET /api/admin/tokens` | – | `{tokens:[TokenDTO & {user:{id,name,email}}]}` | sesi, admin |
| `DELETE /api/admin/tokens/{id}` | – | 204 | sesi, admin |

`TokenDTO`: `{id, name, prefix, scope, all_projects, projects:[{id,key,name}], created_at, expires_at, last_used_at, revoked_at, revoke_reason}`. `last_used_ip` hanya di daftar admin.

**Validasi:** nama 1–60 → 422 `invalid_token_name` "Nama token 1–60 karakter."; `project_ids` harus proyek yang bisa dilihat pembuat → 422 `invalid_projects` "Pilih proyek yang bisa Anda lihat."; maks. 20 token aktif per user (di bawah kunci `0x706d_0015`) → 409 `too_many_tokens` "Maksimal 20 token aktif per akun. Cabut token yang tidak dipakai."; `expires_in_days` di luar pilihan → 422 `invalid_expiry`.

**Pencabutan otomatis** (G33): `auth.Sessions.RevokeAllForUser` (satu-satunya titik yang dipakai nonaktifkan user, reset password lewat email, dan `admin reset-password`) juga mengisi `revoked_at` semua token user itu dengan `revoke_reason` yang sesuai. Ganti password sendiri (bila ada) memakai fungsi yang sama.

**UI:**
- **Pengaturan › Token API** (`web/src/app/(app)/settings/page.tsx`, komponen `web/src/components/settings/ApiTokens.tsx`):
  - judul "Token API", teks "Token membiarkan skrip dan integrasi memakai pm-app atas nama Anda, dengan hak akses Anda. Simpan seperti password." + tautan "Dokumentasi API";
  - tabel: Nama · Akses ("Baca" / "Baca dan tulis") · Proyek ("Semua proyek" / "BIL, OPS") · Terakhir dipakai ("Belum pernah" / "2 jam lalu") · Kedaluwarsa ("12 Mar 2027" / "Tanpa kedaluwarsa" / chip "Kedaluwarsa") · **Cabut**;
  - kosong: "Belum ada token." + **Buat token**;
  - memuat: skeleton 3 baris; gagal: "Token tidak bisa dimuat." + **Coba lagi**;
  - catatan: "Mengganti atau mereset password mencabut semua token Anda."
- **Dialog Buat token:** Nama (placeholder "mis. Laporan mingguan"), Akses (radio **Baca saja** bawaan / **Baca dan tulis**), Proyek (**Semua proyek yang bisa saya lihat** / **Pilih proyek…** multi-select), Kedaluwarsa (30 hari · **90 hari** bawaan · 1 tahun · Tanpa kedaluwarsa, dengan teks bantu "Disarankan memakai kedaluwarsa."). Tombol **Buat token**.
- **Setelah dibuat:** dialog yang sama berganti isi: "Salin token ini sekarang. Token tidak akan ditampilkan lagi." + kotak monospace + **Salin** (pengumuman "Token disalin.") + contoh `curl -H "Authorization: Bearer pm_…" https://…/api/projects` + **Selesai**.
- **Cabut:** "Cabut token "{nama}"?" — "Skrip yang memakainya langsung berhenti bekerja." — **Batal** / **Cabut token**.
- **Admin › Token API** (`web/src/app/(app)/admin/tokens/page.tsx`, tab baru di samping Anggota): tabel semua token aktif dengan kolom Pemilik dan IP terakhir, aksi **Cabut**. Kosong: "Belum ada token API di organisasi ini."
- **Lebar:** 1440 tabel penuh; 1024 kolom Proyek dan Kedaluwarsa pindah ke baris kedua sel Nama; 390 setiap token menjadi kartu (nama, akses, proyek, terakhir dipakai, tombol Cabut 44 px) dan dialog menjadi sheet.

### 5.9 Webhook

#### 5.9.1 Konsep

- Webhook milik **satu proyek**, dibuat dan dikelola admin yang bisa melihat proyek itu (`mutation.RequireAdminProject`, sesi saja, G37). Pemilik = pembuat. Maks. 10 webhook per proyek → 409 `too_many_webhooks` "Maksimal 10 webhook per proyek."
- Sumbernya `project_events` proyek itu, dibaca dengan **kursor tahan lama** `webhooks.last_seq`. Webhook baru mulai dari `projects.event_seq` saat dibuat (tanpa riwayat).
- **Setidaknya sekali**, berurutan per webhook, satu event per POST (G38). Penerima memakai `X-PM-Delivery` sebagai kunci idempoten.

#### 5.9.2 Model data (0029)

**Tabel `webhooks`:**
- `id`, `project_id` (FK CASCADE), `owner_user_id` (FK users), `url text` (≤ 2048), `description text NULL` (≤ 200);
- `secret text NOT NULL`, `prev_secret text NULL`, `prev_secret_until timestamptz NULL` (G42);
- `event_types text[] NULL` (NULL = semua tipe v1);
- `state text NOT NULL CHECK IN ('active','paused','failing','owner_lost')`, `paused_reason text NULL CHECK IN ('admin','gone')`;
- `last_seq bigint NOT NULL`;
- `attempt int NOT NULL DEFAULT 0`, `next_attempt_at timestamptz NULL`, `failing_since timestamptz NULL`, `last_status int NULL`, `last_error text NULL` (≤ 500, tanpa isi respons), `last_delivered_at timestamptz NULL`;
- `gap_from_seq bigint NULL`, `gap_to_seq bigint NULL`, `gap_reason text NULL CHECK IN ('pruned','restore','skipped')`, `gap_at timestamptz NULL`, `gap_notified boolean NOT NULL DEFAULT true`;
- `version`, `created_at`, `updated_at`.
- Indeks `(project_id)`, `(state, next_attempt_at)`.

**Tabel `webhook_deliveries`:** `id`, `webhook_id` (FK CASCADE), `seq bigint NULL` (NULL untuk ping), `event_type`, `attempt`, `status int NULL`, `error text NULL`, `duration_ms int`, `at`. Indeks `(webhook_id, at DESC)`. 100 terakhir per webhook (job housekeeping).

#### 5.9.3 Worker

Paket baru `api/internal/webhooks`: `service.go` (CRUD), `worker.go`, `egress.go` (klien HTTP berpenjaga), `public.go` (pemetaan payload), `sign.go`.

- **Pemimpin:** worker berjalan hanya di container yang memegang kunci advisory sesi `0x706d_0007` (pola `jobs.Runner`); yang lain mencoba lagi tiap 5 detik. Dua container yang tumpang tindih saat deploy tidak pernah mengirim ganda.
- **Bangun:** `webhooks.Notifier` ikut di `events.MultiPublisher`. `PublishProject` membangunkan worker bila proyek punya webhook aktif (peta di memori, disegarkan setiap CRUD webhook dan setiap 60 detik). Ditambah polling 5 detik sebagai jaring pengaman.
- **Putaran per webhook** (maks. 4 webhook dikirim bersamaan; satu webhook selalu berurutan):
  1. `state = 'active'` dan `next_attempt_at` lewat atau NULL;
  2. cek pemilik: aktif **dan** `pm_can_view_project(pemilik, proyek)`; gagal → `state = 'owner_lost'`, tanpa pengiriman (G59);
  3. cek gap: `last_seq < MinRetainedEventSeq − 1` → catat gap (§5.9.6) dan majukan kursor;
  4. baca ≤ 100 event `seq > last_seq` (`events.LoadSince`); event yang tipenya tidak dipetakan atau tidak dipilih langsung dilewati (kursor maju tanpa POST);
  5. untuk tiap event: bangun payload publik, kirim, catat `webhook_deliveries`; 2xx → `UPDATE webhooks SET last_seq = $seq, attempt = 0, … WHERE id = $id AND last_seq = $prev` (tidak ada transaksi terbuka selama HTTP);
  6. gagal → jadwal retry (§5.9.5) dan berhenti untuk webhook ini.
- **Klien:** timeout koneksi 5 detik, total 10 detik, badan respons dibaca maks. 64 KiB lalu dibuang, tanpa proxy, tanpa redirect (`CheckRedirect` → `http.ErrUseLastResponse`; 3xx = gagal), TLS diverifikasi, `User-Agent: pm-app-webhook/1`.

#### 5.9.4 Penjaga SSRF (G41)

Validasi URL saat dibuat/diubah **dan** pemeriksaan alamat di setiap koneksi:
- skema `https`; `http` hanya untuk host di `WEBHOOK_ALLOW_HOSTS`;
- tanpa userinfo, tanpa fragmen, host bukan kosong; port 443 atau 8443 (port lain hanya untuk entri allowlist yang menyebut port);
- **pemeriksaan saat dial:** `net.Dialer.Control` memeriksa **alamat IP yang benar-benar dihubungi** (setelah resolusi DNS, untuk setiap percobaan alamat). Karena pemeriksaan terjadi di dial, DNS rebinding antara validasi dan koneksi tidak bisa lolos. Resolver bawaan; tidak ada cache DNS sendiri;
- **ditolak:** `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16` (termasuk metadata cloud), `172.16/12` (termasuk jaringan Docker `172.30.80.0/24` dan `172.30.81.0/24`), `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`; IPv6 `::/128`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, `2001:db8::/32`, `100::/64`; alamat IPv4 yang ditanam di `::ffff:0:0/96`, `64:ff9b::/96` (NAT64) dan `2002::/16` (6to4) diperiksa sebagai IPv4-nya;
- **`WEBHOOK_ALLOW_HOSTS`** (env operator, kosong secara bawaan): daftar `host[:port]` atau CIDR yang boleh walaupun privat, untuk penerima di jaringan kantor (mis. bot chat internal). Hanya operator server yang bisa mengubahnya; admin aplikasi tidak;
- validasi saat simpan me-resolve host sekali untuk memberi pesan cepat, tetapi keputusan yang mengikat tetap di dial.

**Kesalahan:** 422 `invalid_webhook_url` "URL harus diawali https:// dan menunjuk alamat publik."; 422 `webhook_host_blocked` "Alamat ini berada di jaringan internal dan diblokir. Admin server bisa mengizinkannya lewat WEBHOOK_ALLOW_HOSTS."; kegagalan dial karena penjaga dicatat di pengiriman sebagai `blocked_address` (tanpa membocorkan IP internal ke UI: "Alamat tujuan diblokir.").

#### 5.9.5 Tanda tangan, retry, keadaan

- **Header:** `Content-Type: application/json`, `X-PM-Event: item.updated`, `X-PM-Delivery: <webhook_id>.<seq>` (ping: `<webhook_id>.ping.<uuid>`), `X-PM-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. Selama rotasi, header memuat dua `v1=` (rahasia baru lalu lama) sampai `prev_secret_until` (24 jam). Dokumentasi meminta penerima menolak `t` yang lebih dari 5 menit dari jamnya.
- **Retry** (G39): setiap non-2xx (kecuali 410), timeout, dan kegagalan jaringan dicoba lagi setelah 10 dtk, 30 dtk, 2 mnt, 10 mnt, 30 mnt, 1 jam, lalu tiap 2 jam, masing-masing dengan jitter ±20%. Setelah 24 jam gagal berturut-turut → `state = 'failing'`, pengiriman berhenti, kursor tetap (masih menahan prune sampai batasnya).
- **410 Gone** → `state = 'paused'`, `paused_reason = 'gone'` (G58).
- **Keadaan dan transisi:** `active` ⇄ `paused` (admin); `active` → `failing` (24 jam); `active` → `owner_lost` (pemilik); `failing`/`owner_lost`/`paused` → `active` lewat **Lanjutkan** (`attempt = 0`). **Lanjutkan dari sekarang** memindah kursor ke `event_seq` saat ini dan mencatat gap `reason='skipped'`.
- Pemilik pulih aksesnya tidak otomatis mengaktifkan kembali (admin menekan Lanjutkan).

#### 5.9.6 Prune, gap, dan restore

- **Prune menghormati kursor** (`events.Prune`, `queries/events.sql`): untuk tiap proyek, batas hapus = `max(min(batas_waktu_30_hari, min(last_seq) webhook ber-state active/failing/owner_lost), batas_keras)`, dengan `batas_keras` = seq terbesar yang lebih tua dari 37 hari **atau** `event_seq − 200.000`, mana yang lebih besar (G40). Webhook `paused` tidak menahan prune.
- **Gap:** worker atau housekeeping menemukan `last_seq < MinRetainedEventSeq − 1` → `gap_from_seq = last_seq + 1`, `gap_to_seq = MinRetainedEventSeq − 1`, `gap_reason = 'pruned'`, `gap_at = now()`, `gap_notified = false`, kursor dipindah ke `gap_to_seq`. Sebelum event berikutnya, worker mengirim event sintetis `webhook.gap` `{from_seq, to_seq, reason}` lalu `gap_notified = true`. Penerima dianjurkan menyinkronkan ulang lewat API (token). Hal yang sama terjadi saat maju lagi setelah rollback ke image Fase 2 (yang memangkas tanpa melihat kursor).
- **`api admin after-restore`** (`cmd/api/main.go`, G45): setelah `BumpSeqAfterRestore`, setiap webhook mendapat `last_seq = projects.event_seq` (yang sudah dinaikkan 1.000.000), `gap_reason = 'restore'`, `gap_from_seq/gap_to_seq` = kursor lama + 1 … seq baru, `gap_notified = false`, `attempt = 0`. Event sebelum restore mungkin sudah pernah terkirim, dan nomor setelahnya tidak berarti apa-apa bagi penerima, jadi pengiriman dilanjutkan dari event baru dengan pemberitahuan `webhook.gap {reason:"restore"}`. README bagian Restore menyebutkannya.

#### 5.9.7 Payload publik v1 (G43, G44)

**Amplop:**

```json
{
  "schema": "pm.webhook.v1",
  "id": "<webhook_id>.<seq>",
  "type": "item.updated",
  "seq": 1234,
  "occurred_at": "2026-12-12T03:04:05Z",
  "project": {"id": "…", "key": "BIL", "name": "Billing"},
  "actor": {"type": "member", "id": "…", "name": "Budi"},
  "data": {}
}
```

`actor.type` ∈ `member` (dengan `id`, `name`; aksi token: `"via": "api"`), `requester` (tanpa nama dan email), `system`.

**Tipe yang diteruskan** dan isi `data`, dibangun di `webhooks/public.go` dari struct dengan daftar kunci eksplisit (bukan payload event mentah). Status, label, dan nama dibaca saat pengiriman; yang sudah terhapus menjadi `null`.

| Tipe | `data` |
|---|---|
| `item.created`, `item.updated` | `item`: `{id, key, number, type, title, status:{id,name,category}, priority, assignees:[{id,name}], labels:[{id,name}], start_date, due_date, estimate_points, parent_id, cycle_id, module_ids, has_requester, created_at, updated_at, version, url}` |
| `item.deleted` | `{id, key, reason: "deleted"\|"archived"}` |
| `comment.created`, `comment.updated` | `comment`: `{id, item_id, item_key, author: {type:"member",id,name}\|{type:"requester"}, body_text (≤ 16 KiB, `body_truncated`), to_requester, created_at, edited_at}` |
| `comment.deleted` | `{id, item_id}` |
| `relation.created` / `relation.deleted` | `{id, kind, from_item_id, to_item_id}` / `{id}` |
| `attachment.created` / `attachment.deleted` | `{id, item_id, file_name, content_type, size_bytes, url}` / `{id, item_id}` (`url` butuh token baca) |
| `status.updated` | `{statuses:[{id,name,category,position}]}` |
| `label.created`/`updated` / `label.deleted` | `{id,name,color}` / `{id}` |
| `cycle.*`, `module.*` | DTO siklus/modul (modul: `lead:{id,name}`) / `{id}` |
| `page.created`, `page.restored` | `page`: `{id, title, parent_id, url}` |
| `page.updated` | hanya bila `fields` memuat `title` atau `parent`: `page` seperti di atas. Simpan isi (`fields: ["content"]`) **tidak** diteruskan |
| `page.deleted` | `{id}` |
| `project.updated` | `project`: `{id, key, name, archived}` |
| `project.resync` | `{reason}`: data proyek berubah massal (impor, operasi > 100 task); sinkronkan ulang lewat API |
| `webhook.ping` (sintetis) | `{message: "pong"}` |
| `webhook.gap` (sintetis) | `{from_seq, to_seq, reason}` |

**Tidak pernah diteruskan:** `activity.created`, `intake.*` (triase internal), `view.*`, `project.members_changed`, isi halaman, deskripsi task, email apa pun (anggota maupun pemohon), nama/email pemohon, komentar internal dari tipe sistem yang berisi email (`requester_email_skipped` dll.), `client_mutation_id`.

**Test:** set kunci JSON setiap tipe dikunci persis (pola DTO pemohon); fuzz: proyek uji dengan email pemohon `rahasia+…@contoh.id` dan nama pemohon unik menjalankan semua jenis mutasi, lalu tidak ada payload webhook yang memuat string itu.

#### 5.9.8 API kelola webhook (sesi, admin proyek)

| Endpoint | Request | Respons |
|---|---|---|
| `GET /api/projects/{id}/webhooks` | – | `{webhooks:[WebhookDTO]}` |
| `POST /api/projects/{id}/webhooks` | `{url, description?, event_types?: [..]\|null}` | 201 `{webhook, secret}` |
| `PATCH /api/webhooks/{id}` | `{url?, description?, event_types?, state?: "active"\|"paused"}` | `{webhook}` |
| `DELETE /api/webhooks/{id}` | – | 204 |
| `POST /api/webhooks/{id}/ping` | – | 202 `{delivery_id}` (dikirim worker di luar urutan kursor) |
| `POST /api/webhooks/{id}/resume` | `{from: "cursor"\|"now", take_over?: bool}` | `{webhook}` (`take_over`: admin yang menekan menjadi pemilik) |
| `POST /api/webhooks/{id}/rotate-secret` | – | `{secret, previous_valid_until}` |
| `GET /api/webhooks/{id}/deliveries` | – | `{deliveries:[{id, seq, event_type, attempt, status, error, duration_ms, at}]}` |

`WebhookDTO`: `{id, project_id, url, description, event_types, state, paused_reason, owner:{id,name}, last_seq, project_seq, pending, last_status, last_error, last_delivered_at, failing_since, next_attempt_at, gap:{from_seq,to_seq,reason,at}|null, created_at}`. Rahasia hanya muncul di respons buat dan putar ulang. `event_types` hanya boleh tipe di tabel §5.9.7 → 422 `invalid_event_types`. Webhook proyek tersembunyi → 404 `webhook_not_found`; non-admin → 403 `forbidden`.

**UI** (Pengaturan proyek › bagian **Webhook**, hanya admin; `web/src/components/settings/WebhookSettings.tsx`):
- Teks: "Kirim event proyek ini ke layanan lain, misalnya bot chat tim, setiap ada perubahan. Payload tidak pernah memuat email." + tautan "Format payload" (ke dokumentasi API).
- Daftar: URL (terpotong), chip keadaan **Aktif** · **Dijeda** · **Gagal terus** · **Pemilik kehilangan akses**, "Terakhir terkirim 2 menit lalu", "Antrean 3 event".
- Kosong: "Belum ada webhook." + **Tambah webhook**. Memuat: skeleton; gagal: "Webhook tidak bisa dimuat." + **Coba lagi**.
- **Dialog tambah/ubah:** URL ("https://…"), Keterangan (opsional), Event (**Semua event** / **Pilih event…** daftar centang per grup Task · Komentar · Status · Siklus & Modul · Halaman · Proyek). Tombol **Simpan**.
- **Setelah dibuat:** "Rahasia penanda tangan. Salin sekarang; tidak akan ditampilkan lagi." + **Salin** + contoh verifikasi singkat.
- **Detail webhook** (sheet): tabel "Pengiriman terakhir" (Waktu · Event · Status · Durasi · Percobaan), tombol **Kirim ping** · **Jeda**/**Lanjutkan** · **Putar ulang rahasia** · **Hapus**.
- Banner gap: "Event #{from}–#{to} tidak terkirim ({alasan}). Penerima sebaiknya menyinkronkan ulang lewat API." Alasan: "terlalu lama tertunda", "database dipulihkan dari backup", "dilewati oleh admin".
- Banner gagal: "Pengiriman gagal sejak {waktu}: {last_error}. Event ditahan maksimal 7 hari lagi." + **Coba lagi sekarang** (= Lanjutkan dari kursor).
- Banner pemilik: "Pemilik webhook ({nama}) tidak lagi punya akses ke proyek ini. Pengiriman dihentikan." + **Ambil alih dan lanjutkan** (pemilik menjadi admin yang menekan).
- Hapus: "Hapus webhook ke {host}?" — "Event berikutnya tidak akan dikirim." — **Batal** / **Hapus**.
- **Lebar:** 1440 daftar + detail webhook sebagai panel kanan 480 px; 1024 detail sebagai sheet samping; 390 daftar kartu, detail dan dialog sebagai sheet layar penuh, tabel pengiriman menjadi daftar (waktu, event, status).

### 5.10 Impor Jira dan Linear

#### 5.10.1 Alur dan batas

Paket baru `api/internal/importer/csvx` (pembaca CSV berbatas, bersama), `importer/jira`, `importer/linear`. Pola importer Trello (`importer/trello`): **admin saja** (`auth.RequireAdmin`), satu transaksi, `projects.RequireWrite` sebagai pernyataan pertama, satu `project.resync` di akhir, aktivitas `imported` per task tanpa `activity.created` (G47).

| Endpoint | Request | Respons |
|---|---|---|
| `POST /api/projects/{id}/import/{jira\|linear}/preview` | `{csv}` | `{source, issues, comments, statuses:[{name,count,suggested_status_id,suggested_category}], people:[{key,name,email?,count,suggested_user_id}], labels:[{name,count,exists}], modules:[{name,count,exists}], cycles:[{name,start_date,end_date,count,importable}], duplicates, warnings:[{row?,code,message}]}` |
| `POST /api/projects/{id}/import/{jira\|linear}` | `{csv, status_map:{nama:statusId}, member_map:{key:userId\|null}, label_mode:"create"\|"skip", create_modules: bool, include_archived: bool, triage_to_intake: bool (Linear)}` | `{imported_items, imported_comments, skipped, duplicates, created_labels, created_modules, created_cycles, warnings}` |

Preview tidak menulis apa pun (transaksi baca + `projects.Require` + admin); 10 per menit per user.

**Batas** (konstanta di `csvx/limits.go`, pesan mengikuti Trello):
- body ≤ 20 MiB (`MaxBodyBytes` sama dengan Trello) → 413 `payload_too_large`;
- ≤ 5.000 issue → 422 `import_too_large` "Berkas terlalu besar (maksimal 5000 issue).";
- ≤ 500 kolom, sel ≤ 64 KiB (lebih panjang dipotong + peringatan), ≤ 50.000 komentar total dan ≤ 1.000 per issue (sisanya dibuang + peringatan);
- ≤ 200 status berbeda, ≤ 1.000 orang, ≤ 1.000 label;
- modul dan siklus tunduk pada batas proyek yang ada (500/500) → 422 `too_many_modules`/`too_many_cycles` bila impor akan melewatinya;
- relasi tunduk pada `relations.MaxPerItem = 100` (kelebihan dilewati + peringatan).

**Membaca CSV:** UTF-8 (BOM dibuang); bukan UTF-8 → 422 `invalid_csv` "Berkas harus CSV UTF-8."; pemisah dideteksi dari baris header (koma atau titik koma); kutip ganda RFC 4180 dengan baris baru di dalam sel; kolom bernama sama yang berulang (Jira) dikumpulkan sebagai daftar. Baris rusak → 422 `invalid_csv` "CSV tidak bisa dibaca di baris {n}." Header tanpa kolom wajib → 422 `not_jira_csv` "Berkas bukan ekspor CSV Jira (kolom Summary dan Issue key tidak ditemukan)." / `not_linear_csv` "Berkas bukan ekspor CSV Linear (kolom ID dan Title tidak ditemukan)."

**Pemetaan status:** setiap nama status di CSV wajib dipetakan ke status proyek; tujuan berkategori `awaiting_confirmation` ditolak (422 `invalid_mapping` "Status Menunggu Konfirmasi tidak bisa jadi tujuan impor.") supaya impor tidak memicu email pemohon. Status yang tidak dipetakan → 422 `invalid_mapping` "Petakan semua status dulu."

**Impor ulang** (G51): setiap task impor menyimpan `import_source` dan `import_ref` (kunci asli, mis. `ABC-123`). Baris dengan `(project, source, ref)` yang sudah ada dilewati dan dihitung di `duplicates`. Preview sudah melaporkan jumlahnya.

**Tanggal asli** (G46): `items.InsertInput` mendapat `CreatedAt *time.Time` (hanya untuk importer). Task selesai/dibatalkan mendapat baris `item_status_history` `source='import'` dengan `at` = tanggal selesai/batal asli bila ada, selain itu waktu impor. Tanggal tanpa zona dibaca sebagai WIB.

**Teks:** deskripsi (Jira wiki markup, Markdown Linear) diimpor sebagai teks biasa lewat `richtext.DocFromText` (G51), ditambah paragraf penutup "— Diimpor dari {Jira|Linear} {KEY} · dilaporkan oleh {nama} · dibuat {tanggal}".

#### 5.10.2 Pemetaan Jira ("Export Excel CSV (all fields)")

| Kolom Jira | pm-app | Catatan |
|---|---|---|
| `Issue key` | `import_ref` | wajib |
| `Summary` | judul | ≤ 300 karakter, kosong → "(tanpa judul)" |
| `Issue Type` | tipe | Bug → `bug`; Story, New Feature, Feature, Improvement → `feature`; Task, Sub-task, lainnya → `task`; **Epic → modul** (bukan task, G48) |
| `Status` | status | lewat `status_map`. Saran: kolom `Status Category` (To Do → `unstarted` pertama, In Progress → `started`, Done → `done`); bila Done dan `Resolution` ∈ Won't Do/Won't Fix/Duplicate/Cannot Reproduce → `cancelled`; tanpa kolom itu, heuristik nama |
| `Priority` | prioritas | Highest, Blocker → `urgent`; High, Critical → `high`; Medium → `medium`; Low, Lowest, Trivial, Minor → `low`; lainnya → `none` |
| `Assignee` (+ `Assignee Id`) | penerima tugas | lewat `member_map` (kunci = account id bila ada, selain itu nama); saran: email/nama yang cocok dengan anggota |
| `Reporter`, `Creator` | – | hanya di paragraf penutup deskripsi |
| `Labels` (berulang) | label | `label_mode` create/skip seperti Trello |
| `Component/s` (berulang) | modul | dibuat bila `create_modules` (nama dicocokkan tanpa peka huruf besar) |
| `Parent`, `Parent id`, `Parent summary` | `parent_id` atau modul | induk Epic → keanggotaan modul epic itu; induk biasa yang ikut diimpor → sub-task; induk tidak ada di berkas → peringatan |
| `Due Date`, `Custom field (Start date)` | tenggat, tanggal mulai | mulai > tenggat → mulai dibuang + peringatan |
| `Custom field (Story Points)` / `(Story point estimate)` | estimasi | dibulatkan; di luar 0–100 → dibuang + peringatan |
| `Description` | deskripsi (teks biasa) | |
| `Comment` (berulang, `tanggal;accountId;teks`) | komentar impor | penulis lewat `member_map` bila account id dikenal: "{nama} (Jira)"; selain itu "Jira" |
| `Outward/Inward issue link (Blocks)`, `(Relates)`, `(Duplicate)` | relasi | hanya bila kedua ujung ikut diimpor; `blocks`/`relates_to`/`duplicate_of`; siklus dua arah dilewati |
| `Created`, `Resolved` | `created_at`, waktu riwayat selesai | |
| `Sprint` (berulang) | – | tidak diimpor (tanggal sprint tidak ada di CSV), peringatan sekali (G48) |
| `Attachment`, `Watchers`, `Fix Version/s`, `Environment`, kolom lain | – | dilaporkan sebagai jumlah yang diabaikan; `Environment` ditambahkan ke deskripsi |

Format tanggal yang dicoba berurutan: `02/Jan/06 3:04 PM`, `2/Jan/06 3:04 PM`, `02/Jan/06`, `2006-01-02 15:04`, `2006-01-02T15:04:05.000-0700`, `2006-01-02`, termasuk singkatan bulan bahasa Indonesia (Mei, Agu, Okt, Des). Gagal diurai → kosong + peringatan per kolom (dibatasi 50 peringatan, sisanya diringkas).

#### 5.10.3 Pemetaan Linear (Settings › Import/Export › Export CSV)

| Kolom Linear | pm-app | Catatan |
|---|---|---|
| `ID` (mis. `ENG-123`) | `import_ref` | wajib |
| `Title` | judul | |
| `Description` | deskripsi (teks biasa dari Markdown) | |
| `Status` | status | lewat `status_map`; saran nama: Backlog → `backlog`, Todo → `unstarted`, In Progress → `started`, In Review → `review`, Done → `done`, Canceled/Cancelled/Duplicate → `cancelled`; **Triage** → bila `triage_to_intake` (bawaan aktif) task dibuat sebagai permintaan Intake `pending` dan tidak butuh pemetaan (G49) |
| `Priority` | prioritas | Urgent/1 → `urgent`, High/2 → `high`, Medium/3 → `medium`, Low/4 → `low`, No priority/0 → `none` |
| `Estimate` | estimasi | seperti Jira |
| `Assignee`, `Creator` | penerima tugas / penutup deskripsi | `member_map` per nama/email |
| `Labels` (dipisah `, `) | label | |
| `Project` | modul | bila `create_modules` |
| `Cycle Number`, `Cycle Name`, `Cycle Start`, `Cycle End` | siklus | dibuat hanya bila berkas berisi **satu** `Team`, tanggal valid (1–60 hari), dan tidak bertumpuk dengan siklus proyek maupun satu sama lain; siklus bernama dan bertanggal sama yang sudah ada dipakai ulang; selain itu tidak diimpor + peringatan (G49). Siklus yang sudah berakhir boleh dibuat oleh importer (pengecualian F31 khusus impor, dengan baris cakupan `source='create'`) |
| `Parent issue` | `parent_id` | aturan satu tingkat; cucu dilepas + peringatan |
| `Due Date` | tenggat | |
| `Created`, `Completed`, `Canceled` | `created_at`, waktu riwayat selesai/batal | |
| `Archived` | – | kosong = biasa. Terisi: dilewati kecuali `include_archived`; bila diikutkan dan kategori tujuan `done`/`cancelled`, task langsung diarsipkan (`archived_at` = waktu arsip asli) |
| `Started`, `Triaged`, `SLA*`, `Roadmaps`, `Initiatives`, `Project Milestone*` | – | diabaikan, dilaporkan |
| (komentar) | – | ekspor CSV Linear tidak memuat komentar; preview menulis "Komentar tidak tersedia di ekspor CSV Linear." |

#### 5.10.4 UI impor

Halaman `/p/[key]/import` (`web/src/app/(app)/p/[key]/import/page.tsx`, admin) mendapat pilihan sumber **Trello · Jira · Linear** (radiogroup kartu). Untuk Jira dan Linear:
1. **Pilih berkas:** petunjuk ekspor ("Jira: Filter issue → Export → Export Excel CSV (all fields)." / "Linear: Settings → Import / Export → Export CSV."), area seret "Seret berkas CSV ke sini atau **pilih berkas** · maks. 20 MB". Setelah dipilih: "Membaca berkas…" lalu preview.
2. **Petakan:** ringkasan "1.240 issue, 3.122 komentar, 10 sudah pernah diimpor". Tabel status (nama sumber · jumlah · select status tujuan, terisi saran), tabel orang (nama · jumlah · select anggota atau "Jangan tetapkan"), pilihan label ("Buat label baru" / "Lewati label"), centang "Buat modul dari Epic/Komponen" (Jira) atau "dari Project" (Linear), "Sertakan issue yang diarsipkan" (Linear), "Jadikan issue Triage permintaan Intake" (Linear), daftar peringatan yang bisa dilipat.
3. **Impor:** tombol **Impor 1.230 task** (dinonaktifkan sampai semua status dipetakan; teks bantu yang terlihat "Petakan semua status dulu."). Saat berjalan: "Mengimpor… Jangan tutup halaman ini." Selesai: "1.230 task diimpor, 3.122 komentar. 10 dilewati karena sudah pernah diimpor." + **Buka papan**.

Gagal: pesan api inline + **Coba lagi**. **Lebar:** 1440 kolom isi 960 px dengan tabel pemetaan dua kolom (Status | Orang) berdampingan; 1024 tabel pemetaan bertumpuk; 390 langkah sebagai layar penuh berurutan dengan tombol lanjut lengket di bawah, tabel pemetaan sebagai kartu, select sebagai sheet. Catatan di atas tombol: "Impor besar menahan perubahan di proyek ini beberapa detik."

**Anggaran:** preview 5.000 issue ≤ 5 detik; impor 5.000 issue + 20.000 komentar ≤ 60 detik dalam satu transaksi (diukur dan dilaporkan, seperti 1.000 task arsip di fix wave L5).

### 5.11 OpenAPI dan dokumentasi

- **Berkas:** `api/internal/openapi/openapi.yaml` (OpenAPI 3.1, ditulis tangan, deskripsi berbahasa Indonesia, nama field Inggris). Isi: semua rute di `server/routes_token.go` dengan parameter, body, respons sukses dan error (`{"error":{"code","message"}}` dengan daftar kode per rute), skema DTO (Item, Comment, Page, Project, Snapshot, Analytics, Search), `securitySchemes.bearer` (`pm_…`), ekstensi `x-pm-scope: read|write`, dan bagian "Webhook" yang menjelaskan amplop, tipe event, header, dan contoh verifikasi tanda tangan (Go, Node, Python).
- **Disajikan:** `GET /api/openapi.json` (YAML dikonversi ke JSON sekali saat start), butuh sesi atau token baca (G52). `Cache-Control: private, max-age=300`.
- **Halaman dokumentasi:** `/docs/api` di web (`web/src/app/(app)/docs/api/page.tsx`), wajib login, dirender komponen sendiri yang ringan dari JSON itu: daftar endpoint per tag di kiri, detail di kanan (parameter, skema request/respons sebagai pohon, kode error, contoh `curl`), bagian Webhook. Tanpa pustaka dokumentasi pihak ketiga. Tautan dari Pengaturan › Token API dan Pengaturan proyek › Webhook. **Lebar:** 1440 dua panel (daftar 280 px + detail); 1024 daftar sebagai drawer; 390 daftar endpoint sebagai accordion, contoh kode bisa digeser horizontal. Memuat: skeleton; gagal: "Dokumentasi API tidak bisa dimuat." + **Coba lagi**.
- **Versi:** `info.version` = `3.0.0`. Tanpa prefiks `/api/v1` (G53): perubahan di Fase berikutnya hanya aditif; perubahan yang memecah kompatibilitas butuh path baru.
- **Test** (`api/internal/openapi/openapi_test.go`):
  1. spesifikasi lolos `kin-openapi` loader `Validate`;
  2. himpunan (metode, path, `x-pm-scope`) = tabel `routes_token.go`;
  3. handler test setiap rute terdokumentasi memvalidasi respons nyata (status + body) ke skema lewat helper `openapitest.Check(t, req, resp)` (`kin-openapi/openapi3filter`, dependensi test saja);
  4. setiap kode error yang dikembalikan handler test untuk rute itu tercantum di spesifikasi.

## 6. Rulings

Format: Ruling: keputusan — alasan — risikonya kalau salah. Diambil Claude atas nama pemilik (mode otonom); mengikat builder dan reviewer kecuali dibatalkan pemilik.

**Lintas fitur**
- **G1.** Ruling: kriteria roadmap "non-anggota mendapat 403 di semua jalur" dibaca sebagai "ditolak tanpa data". Sumber daya yang dialamatkan dengan id di proyek yang tidak terlihat tetap menjawab **404 `*_not_found`** seperti di Fase 2 (item, halaman, webhook, view, lampiran), sehingga tidak bisa dibedakan dari yang tidak ada. **403** dipakai bila prinsipal sah tetapi haknya kurang dan keberadaannya bukan rahasia baginya: token di luar proyeknya (`token_project_forbidden`), token baca yang menulis (`token_read_only`), token di rute yang bukan untuknya (`token_not_allowed`), non-admin di pengaturan webhook (`forbidden`), koneksi collab yang dicabut (close 4403), langganan WS yang dicabut (`error forbidden`, sudah ada). Payload webhook tidak pernah terkirim bila pemilik kehilangan akses. Test matriks menerima {403, 404} sesuai daftar ini dan memeriksa body tidak memuat data — Fase 2 sudah mengunci 404 untuk tidak membocorkan keberadaan proyek privat, dan mengubahnya menjadi 403 justru membocorkan keberadaan — pemilik yang membaca roadmap secara harfiah melihat 404 di beberapa jalur; perlu penjelasan, bukan perubahan kode.
- **G54.** Ruling: kolom `users.email_notifications` dihapus di migrasi pertama Fase 3 (0024), sesuai rencana desain 2 — kode Fase 2 sudah tidak membacanya dan trigger 0013 tidak dibutuhkan lagi — rollback ke image 1.1 dari DB Fase 3 tidak lagi mungkin (memang tidak didukung; README).
- **G60.** Ruling: Fase 3 dikerjakan sebagai tiga sub-plan berurutan 3a → 3b → 3c di branch `feat/fase-3` dengan nomor migrasi tetap (§9); lane boleh tumpang tindih bila tidak berbagi berkas — satu rencana untuk 14 blok terlalu besar untuk direview sebagai satu kesatuan, dan urutan ini mengirim nilai paling terlihat (tampilan) lebih dulu — kalau pemilik ingin rilis per sub-plan, rilis 3a dan 3b masing-masing butuh catatan rollback sendiri (§5.0.4 sudah per fitur).

**Tabel, Kalender, Gantt**
- **G2.** Ruling: nilai URL `view=spreadsheet|calendar|gantt`, label UI "Tabel", "Kalender", "Gantt"; pengalih diberi nama aksesibel "Tata letak" karena "Tampilan" sudah dipakai untuk view tersimpan — konsisten dengan segmen URL berbahasa Inggris dan istilah yang sudah dipakai — "Tabel" mungkin kurang dikenali dari "Spreadsheet" oleh pengguna Plane; tooltip memuat keduanya.
- **G3.** Ruling: pilihan kolom Tabel disimpan per user per proyek di `localStorage`, bukan di view tersimpan — tanpa migrasi dan tanpa sinkron; kolom adalah preferensi pribadi — susunan kolom tidak bisa dibagikan lewat view; bisa ditambah kemudian sebagai `saved_views.sheet_columns` opsional.
- **G4.** Ruling: Tabel hanya edit satu sel; tanpa tempel banyak sel, isi-ke-bawah, atau edit massal — setiap edit lewat jalur `useItemPatch`/`useMoveItem` yang sudah teruji, dan edit massal status bisa memicu banyak email pemohon — tim yang terbiasa spreadsheet harus mengedit satu per satu.
- **G5.** Ruling: Kalender menempatkan task hanya di tanggal tenggat; tanggal mulai tidak dipakai — satu chip per task membuat grid bulan terbaca dan seret jelas artinya; bentang waktu ada di Gantt — task panjang tidak terlihat "berlangsung" di kalender.
- **G6.** Ruling: menyeret task ke tanggal sebelum tanggal mulainya ikut menggeser tanggal mulai dengan selisih yang sama (durasi tetap), dalam satu PATCH — menghindari 422 `invalid_dates` saat menyeret dan menjaga rencana — pengguna yang hanya ingin memajukan tenggat harus mengubah tanggal mulai lagi di panel.
- **G7.** Ruling: minggu di Kalender, ember analitik, dan header Gantt mulai Senin, tanggal WIB — kebiasaan kantor di Indonesia dan sama dengan preset `this_week` Fase 2 — tidak ada.
- **G8.** Ruling: Gantt tidak menjadwalkan otomatis; bentrok "memblokir" hanya ditandai merah — pergeseran berantai yang tak terduga lebih merugikan daripada penanda; data relasi bisa berisi siklus panjang — tim mengatur ulang jadwal secara manual.
- **G9.** Ruling: mengubah jadwal dengan menyeret bar dan membuat dependensi dengan menyeret hanya di lebar ≥ 1024 px; di bawahnya Gantt hanya-lihat dan edit lewat panel — target sentuh bar 1 hari di skala Minggu hanya 14 px — pengguna tablet potret tidak bisa menyeret bar.
- **G10.** Ruling: dependensi yang dibuat dari Gantt selalu `blocks`; jenis relasi lain dibuat di panel — Gantt hanya menggambar "memblokir" — tidak ada.

**Analitik**
- **G11.** Ruling: "Selesai" = transisi masuk kategori `done` dari kategori lain menurut `item_status_history`, tanpa `source='reassign'`; task yang selesai dua kali dihitung dua kali; Dibatalkan seri sendiri — menghitung kejadian, bukan keadaan, cocok dengan "dibuat vs selesai" per minggu dan tahan terhadap hapus status (F27/F30) — angka bisa sedikit lebih tinggi dari jumlah task unik yang selesai.
- **G12.** Ruling: velocity menghitung bobot task berkategori `done` pada akhir hari terakhir siklus (Dibatalkan tidak dihitung, berbeda dari burndown), 6 siklus terakhir yang berakhir, rata-rata 3 terakhir — velocity mengukur kapasitas kerja nyata, sedangkan burndown mengukur sisa — dua angka "selesai" yang berbeda di halaman siklus dan analitik; catatan di bawah grafik menjelaskannya.
- **G13.** Ruling: analitik tidak realtime; dimuat ulang saat tab difokus bila > 60 detik, plus tombol Muat ulang — agregat mahal dihitung ulang di setiap event — angka bisa tertinggal ≤ 1 menit.
- **G14.** Ruling: halaman "Analitik semua proyek" tersedia untuk semua anggota, hanya atas proyek yang terlihat — sesuai aturan visibilitas spec §7; anggota memang bisa melihat semua proyek publik — tidak ada.
- **G15.** Ruling: analitik tidak menghitung item intake (pending/snoozed/declined) dan item terhapus; item arsip ikut seri historis tetapi tidak ikut distribusi "saat ini" — sama dengan aturan papan dan burndown Fase 2 — task arsip yang dulu Selesai tidak terlihat di "Task per kategori".
- **G55.** Ruling: rentang analitik maks. 366 hari, 30 permintaan per menit per user, `statement_timeout` 5 detik — membatasi biaya per permintaan pada VM kecil — laporan tahunan lintas lebih dari setahun harus dipecah.

**Halaman dan collab**
- **G16.** Ruling: halaman satu tingkat (halaman + sub-halaman) — cukup untuk wiki tim kecil, dan sama dengan aturan sub-task — dokumentasi besar butuh judul berawalan atau pencarian; skema `parent_id` mendukung kedalaman lebih bila dibuka nanti.
- **G17.** Ruling: judul halaman disimpan lewat REST (perubahan terakhir menang), bukan di dokumen Yjs — judul dipakai di daftar, pencarian, notifikasi, dan webhook tanpa membaca state Yjs — dua orang yang mengetik judul bersamaan: yang terakhir menang.
- **G18.** Ruling: hapus halaman = hapus lunak 30 hari (bersama sub-halamannya), hanya pembuat atau admin yang boleh menghapus, semua penulis boleh memulihkan, purge otomatis setelah 30 hari — dokumen kolaboratif bernilai tinggi dan penghapusan tidak sengaja harus bisa dibatalkan — sampah menyimpan data 30 hari lebih lama.
- **G19.** Ruling: izin halaman = izin proyek (baca bila bisa melihat proyek, tulis bila bisa menulis); tanpa halaman privat — satu aturan visibilitas di seluruh aplikasi — catatan sensitif harus di proyek privat.
- **G20.** Ruling: editor halaman tanpa gambar, tabel, dan embed di Fase 3 — sama dengan ruling tempel Fase 2 (gambar sebagai lampiran), dan mengurangi permukaan XSS/ukuran state — dokumen spesifikasi yang butuh tabel memakai daftar.
- **G21.** Ruling: collab menyimpan dengan debounce 2 detik (maks. 10 detik); tanpa penyimpanan IndexedDB di browser; selama ada perubahan belum tersimpan, browser meminta konfirmasi sebelum tab ditutup — restart collab tidak menghilangkan karakter selama tab penulis tetap terbuka (state Yjs di tab disinkronkan ulang), dan IndexedDB menyimpan isi dokumen di komputer bersama — kalau collab mati keras **dan** penulis menutup tab dalam jendela ≤ 10 detik yang sama, ketikan terakhir hilang.
- **G22.** Ruling: state Yjs per halaman maks. 2 MiB; lewat batas, halaman menjadi hanya-baca dengan pesan untuk memecah isi — melindungi memori collab (512 MiB) dan ukuran baris — halaman sangat panjang yang sering diedit (riwayat Yjs ikut membesar) bisa mencapai batas; pemecahan manual.
- **G23.** Ruling: pencabutan akses collab didorong dari Go setelah commit, ditambah pemeriksaan ulang semua koneksi tiap 60 detik — biasanya < 2 detik, paling lama 60 detik walaupun pemberitahuan hilang — selama ≤ 60 detik pada kasus terburuk user yang dikeluarkan masih melihat ketikan.
- **G24.** Ruling: simpan isi dari collab tetap diterima walaupun proyek baru saja diarsipkan, tetapi ditolak untuk halaman terhapus — ketikan sebelum arsip adalah pekerjaan sah, sedangkan halaman terhapus tidak boleh hidup lagi — beberapa detik isi bisa berubah setelah proyek diarsipkan.
- **G25.** Ruling: notifikasi mention halaman dikirim saat simpan untuk user yang baru disebut, ditahan 10 menit per (halaman, user), aktornya editor terakhir di jendela simpan — mention diketik huruf per huruf dan disimpan berkala; tanpa penahan, mengetik ulang mengirim spam — bila dua orang mengedit bersamaan, notifikasi bisa menyebut orang yang salah sebagai pengirim.
- **G26.** Ruling: revisi halaman disimpan per jam selama 30 hari dan hanya bisa dipratinjau/disalin, tidak dipulihkan langsung — memulihkan state Yjs saat orang lain sedang mengedit butuh operasi di collab yang belum ada — mengembalikan isi lama butuh salin-tempel.
- **G27.** Ruling: notifikasi halaman memakai `item_id`/`item_key`/`item_title` = `""` (bukan null) ditambah `target`, `page_id`, `page_title` — bundle web Fase 2 yang masih terbuka tidak crash membaca string kosong — notifikasi halaman di tab lama tampil tanpa judul task sampai dimuat ulang.
- **G28.** Ruling: hasil halaman di `/api/search` sebagai array `pages` terpisah (maks. 5), hanya scope `active`/`archived` — palette menampilkannya sebagai grup sendiri tanpa mengubah bentuk `results` yang dipakai web dan token — klien yang hanya membaca `results` tidak melihat halaman.
- **G29.** Ruling: "siapa yang sedang membuka halaman" di daftar halaman berasal dari presence proyek (kunci `page_id` baru), bukan dari collab — presence sudah tersinkron di halaman proyek; collab hanya tahu dokumen yang sedang dibuka — orang yang membuka halaman lewat tautan langsung tanpa langganan proyek tidak tampil di daftar (di editor tetap tampil lewat awareness).
- **G50.** Ruling: bila collab tidak dikonfigurasi (env kosong), Halaman tetap bisa dibuat, diberi judul, dibaca, dan dicari, tetapi isi hanya-baca dengan pesan "edit bersama sedang tidak tersedia" — instalasi dev/uji dan jendela rollback tetap berjalan — tidak ada.
- **G56.** Ruling: email mention halaman memakai preferensi jenis `mentioned` yang sudah ada — tanpa jenis preferensi baru di Pengaturan — user yang ingin email mention task tetapi bukan halaman tidak bisa memisahkannya.
- **G57.** Ruling: satu instance collab tanpa Redis/sinkron antar-instance — sesuai skala ±50 orang dan spec (satu instance api) — collab menjadi titik tunggal; restart aman menurut G21.

**Token API**
- **G30.** Ruling: token hanya berlaku di rute yang tercantum di `server/routes_token.go` (§5.8.3); semua rute lain, WebSocket `/ws`, collab, dan semua endpoint admin menolaknya dengan 403 `token_not_allowed` walaupun pemiliknya admin — daftar izinkan (allowlist) lebih aman daripada daftar larangan, dan menjadi sumber kebenaran OpenAPI — integrasi yang butuh endpoint lain menunggu rute itu ditambahkan ke tabel.
- **G31.** Ruling: scope hanya `read` dan `write` (tulis mencakup baca); token tidak bisa menghapus apa pun, mengarsipkan, mengubah intake, mengunggah, atau mengirim komentar ke pemohon — skrip yang salah tidak bisa merusak data permanen atau mengirim email ke orang di luar tim — skrip pembersihan harus dijalankan manual di UI.
- **G32.** Ruling: kedaluwarsa bawaan 90 hari (pilihan 30/90/365 hari/tanpa), maks. 20 token aktif per user — token bocor tidak berlaku selamanya secara bawaan, tetapi skrip jangka panjang tetap bisa — skrip berhenti saat token kedaluwarsa; UI menampilkan tanggalnya.
- **G33.** Ruling: nonaktifkan user, reset password, dan `admin reset-password` mencabut semua token user itu (lewat `RevokeAllForUser`) — akun yang diambil alih tidak boleh meninggalkan token yang dibuat penyerang — integrasi berhenti setelah reset password dan harus dibuat ulang.
- **G34.** Ruling: 600 request per menit per token per proses — cukup untuk sinkronisasi skrip, membatasi skrip yang macet — skrip sinkron massal harus mengatur jeda.
- **G35.** Ruling: admin bisa melihat dan mencabut semua token; tidak ada tabel audit, tetapi baris token menyimpan `created_at`, `last_used_at`, `last_used_ip`, `revoked_*` — audit log adalah fitur berbayar Plane yang ditunda (spec §3); kolom ini cukup untuk memutuskan pencabutan — tidak ada jejak setiap request token.
- **G36.** Ruling: perubahan lewat token tercatat atas nama pemilik dengan label "{nama} (API)" — tim bisa membedakan aksi skrip dari aksi manusia tanpa kolom baru — komentar lewat token tampil sebagai komentar pemilik (aktivitasnya berlabel API).

**Webhook**
- **G37.** Ruling: webhook per proyek, dibuat dan dikelola admin, pemiliknya pembuat, maks. 10 per proyek — webhook mengirim data proyek ke luar dan menyentuh jaringan; admin sudah mengelola pengaturan proyek — anggota biasa harus meminta admin.
- **G38.** Ruling: satu event per POST, berurutan per webhook, setidaknya sekali, maks. 4 webhook dikirim bersamaan — penerima sederhana (bot chat) mudah ditulis dan urutan terjaga — satu penerima lambat menahan antreannya sendiri.
- **G39.** Ruling: retry 10 dtk, 30 dtk, 2 mnt, 10 mnt, 30 mnt, 1 jam, lalu tiap 2 jam sampai 24 jam, kemudian berhenti (`failing`) sampai admin melanjutkan — memenuhi "dicoba ulang setelah 500" dengan cepat tanpa membanjiri penerima yang mati — penerima yang mati lebih dari 24 jam butuh tindakan admin.
- **G40.** Ruling: prune menahan event untuk kursor webhook paling lama 7 hari di atas retensi 30 hari dan paling banyak 200.000 event per proyek; lewat batas itu event dipangkas dan webhook mendapat keadaan gap + event `webhook.gap` — tabel `project_events` tidak boleh tumbuh tanpa batas karena satu penerima mati — penerima yang mati > 37 hari kehilangan event dan harus sinkron ulang lewat API.
- **G41.** Ruling: URL webhook wajib https ke alamat publik; alamat privat/loopback/link-local/metadata/Docker diblokir saat dial (tahan DNS rebinding), tanpa redirect; pengecualian hanya lewat env operator `WEBHOOK_ALLOW_HOSTS` — admin aplikasi tidak boleh bisa menjangkau jaringan internal server, sedangkan penerima intranet kantor tetap mungkin lewat keputusan operator — bot chat di jaringan kantor butuh operator server untuk mengizinkannya.
- **G42.** Ruling: rahasia webhook disimpan apa adanya di DB (dibutuhkan untuk menandatangani), hanya ditampilkan sekali, bisa diputar dengan masa tumpang 24 jam — tanpa kunci enkripsi tambahan yang harus dikelola dan dipulihkan bersama backup; dump DB sudah berisi data sensitif (spec §8.5) — siapa pun yang membaca dump bisa memalsukan tanda tangan webhook sampai rahasia diputar.
- **G43.** Ruling: payload publik v1 dibangun dari struct dengan daftar kunci eksplisit; tidak pernah memuat email (anggota maupun pemohon), nama pemohon, deskripsi task, atau `client_mutation_id`; pemohon hanya `has_requester` dan aktor `{type:"requester"}` — roadmap mewajibkan tanpa email pemohon; nama pemohon juga data pribadi orang di luar tim — integrasi yang butuh pemohon harus memakai API dengan token.
- **G44.** Ruling: yang diteruskan hanya tipe di §5.9.7; `activity.*`, `intake.*`, `view.*`, `project.members_changed`, dan simpan isi halaman tidak diteruskan — aktivitas dan triase adalah data internal; simpan isi terjadi tiap beberapa detik — penerima tidak tahu isi halaman berubah (judul dan halaman baru tetap diteruskan).
- **G45.** Ruling: `admin after-restore` memindah kursor setiap webhook ke `event_seq` baru dan mengirim `webhook.gap {reason:"restore"}` — event lama mungkin sudah terkirim sebelum restore dan nomornya tidak lagi bermakna — penerima mungkin melewatkan perubahan yang hilang bersama restore (memang hilang dari pm-app juga).
- **G58.** Ruling: jawaban 410 Gone menjeda webhook (`paused`, alasan `gone`) tanpa retry — konvensi umum "endpoint ini sudah tidak ada" — penerima yang salah memakai 410 untuk error sementara harus dilanjutkan manual.
- **G59.** Ruling: sebelum setiap putaran, pemilik webhook harus aktif dan bisa melihat proyek; turun dari admin tidak menghentikan webhook — yang dijaga adalah akses data, bukan hak kelola; admin lain bisa mengambil alih — webhook milik mantan admin tetap berjalan sampai dihapus atau diambil alih.

**Impor**
- **G46.** Ruling: task impor memakai tanggal dibuat dan tanggal selesai/batal asli (bukan waktu impor) — analitik "dibuat vs selesai" dan riwayat tidak melonjak pada hari impor — task impor bisa muncul di ember sebelum proyek dibuat; diterima.
- **G47.** Ruling: impor Jira/Linear khusus admin, diurai di server dalam dua langkah (preview, impor), satu transaksi, satu `project.resync` — sama dengan importer Trello; satu parser yang diuji — impor 5.000 issue menahan penulisan proyek itu hingga ±1 menit.
- **G48.** Ruling: Epic Jira menjadi modul (anaknya anggota modul), Component/s menjadi modul, Sprint tidak diimpor — Epic dan komponen adalah pengelompokan fitur (= modul); CSV Jira tidak memuat tanggal sprint — sprint lama harus dibuat ulang manual bila dibutuhkan.
- **G49.** Ruling: Project Linear menjadi modul; Cycle Linear menjadi siklus hanya bila berkas berisi satu Team dan tanggalnya tidak bertumpuk (siklus yang sudah berakhir boleh dibuat importer); issue Triage menjadi permintaan Intake (bisa dimatikan) — memetakan konsep Linear ke padanan terdekat tanpa melanggar aturan siklus — ekspor multi-team kehilangan siklusnya.
- **G51.** Ruling: impor ulang melewati issue yang kuncinya sudah pernah diimpor ke proyek itu (`import_source`, `import_ref`); deskripsi Jira (wiki markup) dan Linear (Markdown) diimpor sebagai teks biasa — impor bisa diulang dengan aman; konversi markup ke dokumen TipTap rawan dan tidak diminta — format tebal/daftar dari sumber tampil sebagai teks markup.

**OpenAPI**
- **G52.** Ruling: spesifikasi di `GET /api/openapi.json` dan halaman `/docs/api` wajib login atau token; halaman dokumentasi dirender komponen sendiri, tanpa pustaka dokumentasi pihak ketiga — aplikasi internal, permukaan API tidak perlu dipublikasikan; menghindari bundle besar dan CSP tambahan — tampilan dokumentasi lebih sederhana daripada Swagger UI/Scalar; spesifikasi tetap bisa dibuka di alat apa pun.
- **G53.** Ruling: tanpa prefiks `/api/v1`; token memakai path `/api` yang sama, dan perubahan berikutnya hanya aditif — tidak ada handler ganda — perubahan yang memecah kompatibilitas di masa depan butuh path baru.

## 7. Keputusan sebelumnya yang tetap berlaku, dan yang diserahkan ke builder

**Tetap berlaku:**
- **Roadmap (atas nama pemilik):** impor Jira/Linear lewat CSV ekspor (bukan API); token disimpan sebagai hash dengan scope, per proyek, `last_used_at`, dan cabut; Bearer melewati cek Origin hanya bila diautentikasi token; endpoint admin tidak lewat token; collab memuat/menyimpan hanya lewat Go; payload webhook berversi tanpa email pemohon dan aktivitas internal; `after-restore` mereset kursor.
- **Desain 2:** bentuk dan aturan pemanggilan `pm_visible_project_ids`; ambang operasi massal 100 item; satu definisi `reason`; DTO ringkas tanpa deskripsi; evaluator filter Go dengan vektor bersama (kini dipakai analitik); kuota unggah dan throttle email pemohon (berlaku juga untuk aksi token); batas 500 siklus/modul dan 100 relasi per task (berlaku juga untuk impor).
- **Spec:** satu pintu status (§8.3), pemohon hanya melihat judul, catatan, status, dan komentar yang dikirim (§6.3); halaman pemohon tidak menampilkan apa pun dari Fase 3 (test daftar kunci JSON publik tetap); sesi di DB tanpa JWT (§8.5); backup `pg_dump` + uploads.

**Diserahkan ke builder:**
- Pembagian blok menjadi task dan urutan di dalam blok, selama nomor migrasi tetap seperti §5.0.2 dan tiap task bisa direview sendiri.
- Versi pustaka (`@tanstack/react-virtual`, `@hocuspocus/server`/`provider`, ekstensi TipTap collaboration, `y-prosemirror`, `kin-openapi`), selama lisensinya MIT/Apache/BSD.
- Geometri dan algoritme jalur panah Gantt, selama fungsi murninya di `web/src/lib/gantt.ts` diuji dan anggaran §8 terpenuhi.
- Bentuk grafik analitik dan pembagian komponen, selama warna lewat token, ada ringkasan teks, tabel alternatif, dan tooltip keyboard.
- Indeks tambahan untuk analitik dan pencarian halaman, setelah EXPLAIN pada seed (§5.0.6), di migrasi blok masing-masing.
- Nama query sqlc dan bentuk tipe internal paket baru.
- Format peringatan impor (kode dan pengelompokan), selama pesan berbahasa Indonesia dan dibatasi jumlahnya.
- Ukuran antrean `collab.Notifier` dan `webhooks.Notifier`, selama tertulis di doc comment dan kehilangan pemberitahuan ditutup oleh periksa ulang berkala.

**Yang tidak diserahkan** (sudah diputuskan): mode rute dan tabel token (§5.8.2–5.8.3), penghapusan header `Cookie` pada request token, pemeriksaan SSRF di dial (§5.9.4), daftar kunci payload publik (§5.9.7), batas prune 7 hari/200.000 (G40), debounce collab dan batas 2 MiB (G21, G22), periksa ulang 60 detik (G23).

## 8. Kriteria selesai Fase 3

**Kriteria dari roadmap ("Selesai bila"):**
- **Dua browser mengedit Halaman bersama tanpa karakter hilang setelah `collab` di-restart.** E2E dua konteks:
  1. A dan B membuka halaman yang sama; masing-masing mengetik 300 karakter acak berlabel (A: `a0001…`, B: `b0001…`) dengan jeda 20 ms;
  2. di tengah ketikan proses collab E2E dimatikan dengan SIGTERM, lalu (varian kedua) dengan SIGKILL; A dan B terus mengetik selama collab mati (status "Menyambung ulang…");
  3. collab dinyalakan lagi; keduanya tersambung ≤ 5 detik;
  4. setelah "Tersimpan": isi editor A = isi editor B = `pages.content_text` di DB, dan memuat semua 600 penanda.

  Ditambah: halaman dibuka ulang di konteks C setelah restart kedua menampilkan isi yang sama. Ketikan muncul di browser lain ≤ 300 ms p95 (diukur di E2E, dilaporkan).
- **Pencarian menemukan isi Halaman.** E2E: kata unik diketik di halaman → dalam ≤ 15 detik Ctrl+K menemukannya di grup "Halaman" dengan cuplikan; test Go `search` untuk judul, isi (`indonesian` stem), halaman terhapus tidak muncul, scope `archived`.
- **Non-anggota ditolak di semua jalur, termasuk Halaman, token API, dan payload webhook** (makna "403" menurut G1). Test Go matriks: proyek publik/privat × anggota/non-anggota × admin anggota/admin bukan anggota × anggota yang baru dikeluarkan × proyek yang baru diubah privat × (sesi, token semua proyek, token per proyek, token baca) atas:
  - semua endpoint halaman, `collab-token`, revisi, sampah, `/internal/collab/load|store|check` (check mengembalikan `none`);
  - `/api/search` (item dan `pages`), lookup, analitik proyek dan overview, `GET /api/projects`;
  - semua endpoint webhook;
  - setiap rute di tabel token.

  Harapan: status ∈ {403, 404} sesuai G1 dengan kode yang terdokumentasi, body tanpa data. Ditambah:
  - E2E: anggota yang dikeluarkan dari proyek privat saat editor halaman terbuka ditutup koneksinya ≤ 5 detik (pemberitahuan) dan dialog "Anda tidak lagi punya akses…" tampil; test collab: tanpa pemberitahuan (antrean dimatikan), koneksi ditutup ≤ 65 detik oleh periksa ulang;
  - test webhook: pemilik dikeluarkan → `owner_lost`, tidak ada POST berikutnya; payload tidak pernah memuat email/nama pemohon (fuzz §5.9.7);
  - test EXPLAIN: `pm_principal_project_ids` di-inline (tanpa `Function Scan`/`ProjectSet`, `project_members` dan `api_tokens` di rencana) dan setara dengan `pm_visible_project_ids` saat token NULL.
- **Webhook terkirim ≤ 5 detik dengan tanda tangan valid dan dicoba ulang setelah 500.** Test integrasi Go dengan penerima `httptest` (lewat `WEBHOOK_ALLOW_HOSTS`): perubahan task → POST diterima ≤ 5 detik setelah commit (p95 ≤ 2 detik dari 50 percobaan), `X-PM-Signature` diverifikasi dengan rahasia, `X-PM-Delivery` unik; penerima menjawab 500 dua kali lalu 200 → event yang sama dikirim tiga kali, percobaan kedua 8–12 detik setelah yang pertama, kursor maju hanya setelah 200, event berikutnya tidak mendahului. E2E: halaman Pengaturan › Webhook menampilkan pengiriman dengan status 500 lalu 200.
- **Contoh CSV Jira dan Linear berhasil diimpor.** Fixture di `api/internal/importer/jira/testdata/` dan `linear/testdata/`: ekspor nyata yang dianonimkan (Jira "all fields" dengan kolom berulang, komentar, tautan, epic, sub-task, tanggal format `dd/MMM/yy`; Linear dengan triage, cycle, project, parent, archived) ditambah kasus rusak (bukan UTF-8, kolom wajib hilang, > 5.000 baris, sel > 64 KiB). Test Go memeriksa hasil per baris; E2E mengimpor kedua contoh lewat UI dan membuka papan; impor kedua kali melaporkan semua sebagai duplikat.
- **Semua suite hijau** (`make test-api`, `make test-web`, `make test-collab`, `make e2e`). **Reality Checker lulus.**

**Anggaran terukur** (production build, Chromium, mesin dev, seed §5.0.6; dilaporkan dengan angka):
- **Tabel 1.200 baris:** render pertama ≤ 150 ms setelah snapshot siap; gulir terprogram 5 detik tanpa long task > 50 ms; DOM ≤ 60 baris; edit → nilai tampil ≤ 50 ms; browser lain < 1 detik.
- **Kalender:** ganti bulan ≤ 100 ms; lepas seret → tampil ≤ 50 ms; browser lain < 1 detik; keyboard ("Pindah ke tanggal…") lulus E2E.
- **Gantt 1.200 baris, 300 relasi:** render pertama ≤ 200 ms; seret bar tanpa long task > 50 ms; panah viewport ≤ 10 ms per frame; bentrok "memblokir" ditandai (unit test geometri dan E2E).
- **Analitik:** p95 server proyek ≤ 300 ms (10.000 item, 60.000 riwayat, rentang 12 bulan, dengan dan tanpa filter); overview ≤ 800 ms; dilaporkan bersama EXPLAIN.
- **Token:** overhead autentikasi token p95 ≤ 5 ms (satu lookup berindeks).
- **Impor:** preview 5.000 issue ≤ 5 detik; impor 5.000 issue + 20.000 komentar ≤ 60 detik.
- **Snapshot:** 200 halaman menambah ukuran snapshot proyek 1.200 kartu ≤ 5%.

**Tambahan dari desain ini:**
- **Prinsipal:** test rute §5.8.2 (setiap rute di luar tabel menolak token; Bearer + cookie admin → 403; `Authorization` rusak + cookie → 401; cookie tanpa Origin → 403 `bad_origin`; rute publik dengan token → 403). Token dicabut, kedaluwarsa, pemilik dinonaktifkan, dan setelah reset password → 401. Token per proyek: proyek lain → 403 `token_project_forbidden`, dan tidak muncul di `/api/projects`, pencarian, maupun overview.
- **Paritas filter:** analitik dengan `filter=` menghitung himpunan yang sama dengan Papan (test Go memakai `cases.json` + agregat).
- **Satu pintu status:** test pemindai `queries/*.sql` Fase 2 tetap hijau; edit status dari Tabel memunculkan dialog Menunggu Konfirmasi (E2E).
- **Collab:** test Vitest §5.6.7; test Go `store` (410 halaman terhapus, 413 > 2 MiB, 422 isi rusak, revisi per jam, mention ditahan 10 menit, satu `page.updated` per simpan); listener internal menolak tanpa rahasia dan tidak terjangkau lewat Caddy (`/api/internal/...` → 404, `smoke.sh`).
- **Webhook:** unit test penjaga SSRF untuk setiap rentang §5.9.4, IPv4-mapped/NAT64/6to4, host yang me-resolve ke alamat privat, DNS rebinding (resolver uji yang menjawab publik lalu privat → ditolak saat dial), redirect 302 ke alamat privat → gagal tanpa mengikuti; prune menahan event untuk kursor sampai batas G40 lalu gap + `webhook.gap`; `after-restore` → gap `restore`; rollback-lalu-maju (prune ala Fase 2 menghapus event yang ditahan) → gap `pruned`; dua worker (dua pool) tidak pernah mengirim event yang sama dua kali.
- **Tab lama:** unit test `ProjectSync` protokol 3 (bundle Fase 2 di `src/lib/sync/legacy`) diberi rekaman event Fase 3: tanpa error, seq maju, `page.*` diabaikan; E2E tab protokol 3 menampilkan bilah "Versi baru…".
- **Rollback:**
  - `TestMigrateUpDownUp` hijau sampai 0030; `TestFase3MigrationsOnLiveData`;
  - image api `feat/fase-2` dijalankan terhadap salinan DB 0030 dengan data Fase 3 (halaman, notifikasi halaman, view `gantt`, token, webhook): `deploy/smoke.sh`, login, papan, pindah kartu, inbox (notifikasi halaman tersembunyi), view `gantt` terbuka sebagai Papan. Dilakukan Reality Checker, hasil dilaporkan.
- **Keadaan UI:** setiap layar baru (Tabel, Kalender, agenda HP, Gantt, Analitik proyek dan lintas proyek, daftar/editor/sampah/riwayat Halaman, Token API, Admin › Token API, Webhook, Impor Jira/Linear, Dokumentasi API) punya keadaan memuat, kosong, dan gagal dengan copy di §5. Dicek **UI Designer** di 390, 1024, dan 1440 px; pemeriksaan axe lulus untuk grid Tabel, Kalender, editor Halaman, dan dialog token.
- **Review:** UI Designer untuk setiap layar; **Security Architect** atau **Application Security Engineer** untuk prinsipal/token, webhook (SSRF, payload), collab (token, endpoint internal, pencabutan); **Realtime Collaboration Engineer** untuk collab; **Database Optimizer** untuk analitik dan prune; **Code Reviewer** per task; **Reality Checker** di akhir.
- `deploy/README.md` mendapat bagian "Update ke Fase 3" dan "Rollback dari Fase 3": rahasia baru, collab, `WEBHOOK_ALLOW_HOSTS`, token berhenti selama rollback, webhook gap saat maju lagi, rollback ke 1.1 tidak didukung, restore + `after-restore` mereset kursor webhook.

## 9. Pembagian sub-plan

Satu rencana untuk semua blok terlalu besar (G60). Tiga sub-plan, masing-masing dengan rencana, ledger, dan Reality Checker sendiri, di branch `feat/fase-3` (lane di worktree terpisah lalu di-merge):

| Sub-plan | Blok | Migrasi | Hasil yang bisa dicoba | Agen utama |
|---|---|---|---|---|
| **3a Tampilan dan analitik** | A, B, C, D, E, F (+ E2E dan perf) | 0024, 0025, 0026 | Tabel, Kalender, Gantt, Analitik di proyek nyata | Frontend Developer, Backend Architect (analitik), UI Designer, Database Optimizer, Test Automation Engineer |
| **3b Halaman bersama** | G, H, I (+ E2E restart) | 0027 | Halaman dengan edit bersama, pencarian, mention | Backend Architect, Realtime Collaboration Engineer, DevOps Automator (compose/Caddy), Frontend Developer, UI Designer, Security Architect |
| **3c Integrasi** | J, K, L, M (+ E2E) | 0028, 0029, 0030 | Token API, webhook, impor Jira/Linear, dokumentasi API | Backend Architect, API Platform Engineer, Application Security Engineer, Frontend Developer, API Tester |

**Ketergantungan:**
- 3b menaikkan protokol ke 4 (tugas pertama blok G). 3a tidak butuh protokol baru dan bisa dirilis di belakang protokol 3 bila pemilik ingin rilis per sub-plan.
- 3c blok J (prinsipal) tidak bergantung pada 3a/3b dan boleh mulai paralel di lane sendiri; `pm_principal_project_ids` lalu dipasang ke query analitik (3a) dan pencarian halaman (3b) setelah keduanya di-merge.
- 3c blok L memetakan `page.*` ke payload publik, jadi di-merge setelah 3b.
- Kriteria akhir §8 dinilai setelah ketiganya di-merge; Reality Checker Fase 3 menjalankan uji rollback ke image `feat/fase-2` di sana.
