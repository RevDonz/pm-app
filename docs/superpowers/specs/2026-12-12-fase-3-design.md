# Desain Fase 3: perencanaan dan dokumentasi pm-app

Tanggal: 2026-12-12 · Status: disetujui di depan oleh pemilik (`/kerjakan-semua`, mode otonom). Setiap keputusan yang menggantikan pertanyaan ke pemilik dicatat sebagai **Ruling G1–G94** di §6 (revisi setelah review: lihat Riwayat review dan Lampiran A) (keputusan — alasan — risikonya kalau salah) dan dirujuk di badan dokumen sebagai "(G12)".
Dokumen induk: `docs/superpowers/specs/2026-12-10-pm-app-design.md` (selanjutnya "spec"). Cakupan dan kriteria "Selesai bila": `docs/superpowers/plans/roadmap.md` bagian Fase 3. Fondasi: `docs/superpowers/specs/2026-12-11-fase-2-design.md` (selanjutnya "desain 2") beserta ruling F1–F37 dan fix wave API (kuota unggah, throttle email pemohon, batas per proyek).
Disusun oleh Software Architect dari kode di `feat/fase-3` (= Fase 2 selesai, migrasi terakhir `0023_fase2_hardening`, `events.ProtocolVersion = 3`, web `PROTOCOL_VERSION = 3`).

## Riwayat review

Versi pertama (`6a01e8b`) direview empat agen secara read-only. Hasilnya ada di `.superpowers/` worktree ini:
- **Builder check** (Senior Project Manager): 12 pertanyaan; semua jawaban yang direkomendasikan diterima controller;
- **Backend Architect**: 1 Critical (simpan collab tidak monoton), 9 Important, 13 Minor;
- **Security Architect**: 3 High (XSS lewat isi Yjs dan tanpa CSP, Go memercayai collab sepenuhnya, PII di payload webhook), 7 Medium, 10 Low;
- **UI Designer**: 14 Important, 20 Minor.

Revisi ini menyelesaikan **semua** temuan. Bila dua review bertentangan, dipilih opsi yang lebih ketat untuk keamanan dan keselamatan data. Keputusan baru dicatat sebagai **G61–G94**; ruling lama yang berubah ditandai **(revised)** di tempatnya. Pemetaan per temuan ada di **Lampiran A**. Satu bagian temuan ditolak, dengan alasan di G94 dan Lampiran A.

Pemeriksaan sub-plan berikutnya tetap dibuka dengan review desain bagiannya (UI Designer, Backend Architect, Security Architect, Realtime Collaboration Engineer). Temuan baru diberi nomor setelah G94.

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
- Pengguna yang dikeluarkan dari proyek privat, user yang dinonaktifkan, atau sesi yang direset passwordnya masih bisa membaca atau mengetik di Halaman lebih dari 60 detik kemudian.
- Isi Halaman yang bisa menjalankan skrip, menyisipkan atribut, atau membuat tautan `javascript:` di browser anggota lain (termasuk lewat update Yjs mentah yang tidak melewati editor).
- collab yang dibobol bisa membaca atau menulis halaman yang tidak sedang dibuka siapa pun, atau mengirim notifikasi atas nama orang lain.
- Simpan yang lebih lama menimpa isi yang lebih baru di database.
- Token API yang bisa membuat pm-app mengirim email ke alamat luar (pemohon).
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
- **Prinsipal di setiap cek visibilitas.** Semua cek akses menerima `auth.User` lengkap (termasuk `Token`), tidak pernah `userID` saja (G75).
- **Tidak ada transaksi yang menunggu kunci proyek tanpa batas dari jalur otomatis:** `store` collab memakai `lock_timeout` 3 detik (G68); impor menahan kunci proyek paling lama ±1 menit (G47).
- **Jendela rollback "web dulu":** web Fase 2 terhadap api protokol 4 menampilkan bilah "Versi baru…" yang tidak hilang setelah dimuat ulang. Jendelanya harus beberapa menit saja, lalu api langsung di-rollback (README).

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
| **A (dipilih)** | **Rute `/api` yang sama**, prinsipal diputuskan sekali di middleware pusat; `auth.RequireUser` mencocokkan pola rute + metode ke satu tabel rute token (`server/routes_token.go`), yang juga menjadi sumber kebenaran OpenAPI (G63). Rute publik memakai `auth.NoToken`. | Tidak ada handler ganda; `Mount` yang ada tidak berubah; test bisa menelusuri semua rute chi dan membuktikan setiap rute di luar tabel menolak token. | Middleware pusat menyentuh semua request; harus diuji dengan matriks. |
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
| **A (dipilih)** | **Ditulis tangan** (`api/internal/openapi/openapi.yaml`, **OpenAPI 3.0.3** supaya `kin-openapi` memvalidasi `nullable` dengan benar). `go generate` menghasilkan `openapi.json` yang di-embed (tanpa parser YAML di binary produksi). Dikunci satu suite kontrak di `server/openapi_contract_test.go`: daftar path+metode+scope = tabel rute token; setiap rute dipanggil dengan token (sukses + error terdokumentasi) terhadap `server.New` penuh dan responsnya divalidasi `openapi3filter`; spesifikasi lolos validator; YAML dan JSON sinkron (G52). | Tanpa anotasi di handler, tanpa framework baru; test mencegah dokumen basi. | Menulis skema dengan tangan; fitur JSON Schema 2020-12 (3.1) tidak dipakai. |
| B | Anotasi swaggo di handler. | Dekat dengan kode. | Anotasi di ±40 handler, tetap bisa basi (tidak divalidasi ke respons nyata). |
| C | Framework code-first (huma). | Spesifikasi selalu sinkron. | Menulis ulang semua handler. |

### 4.9 Versi protokol
Satu pendekatan yang masuk akal: **`events.ProtocolVersion` naik ke 4** di rilis Fase 3 (web `PROTOCOL_VERSION = 4` di rilis web yang sama), karena snapshot mendapat `pages` dan ada tipe event `page.*`. Tab lama (protokol 3) menampilkan bilah "Versi baru…" dan tetap benar sampai dimuat ulang karena mengabaikan tipe yang tidak dikenal (desain 2 §4.6, satu kenaikan per fase).

## 5. Desain

### 5.0 Fondasi lintas fitur

#### 5.0.1 Urutan dan ketergantungan

| Blok | Isi | Bergantung pada | Migrasi | Sub-plan |
|---|---|---|---|---|
| A | Fondasi 3a: hapus `email_notifications`, layout view baru, indeks analitik (hanya yang terbukti perlu), seed data uji diperluas; **fondasi web** §5.0.7: CSP seluruh aplikasi, token warna baru, `LoadFailed`/`EmptyState`, label kategori disatukan | – | 0024, 0025, 0026 | 3a |
| B | Pengalih tata letak + toolbar per tata letak + view tersimpan 5 layout + `useItemPatcher` + input cepat di semua tata letak | A | – | 3a |
| C | Tabel | B | – | 3a |
| D | Kalender | B | – | 3a |
| E | Gantt | B | – | 3a |
| F | Analitik (per proyek + lintas proyek) | A | – | 3a |
| G | Halaman: data, REST, hibah collab, pencarian, notifikasi target generik (semua query notify/mail), protokol 4 | – | 0027 | 3b |
| H | Container `collab` (simpan monoton, batas sumber daya) + listener internal Go + deploy jaringan | G | – | 3b |
| I | UI Halaman (daftar, editor bersama dengan skema render ketat, riwayat, sampah) + copy bilah sistem | G, H | – | 3b |
| J | Prinsipal terpusat + token API + `pm_principal_project_ids` + pemindai cek visibilitas | – | 0028 | 3c |
| K | OpenAPI 3.0.3 + suite kontrak + halaman dokumentasi | J | – | 3c |
| L | Webhook (worker adil, SSRF allowlist positif, payload publik, `actor_kind`, prune, after-restore) | J, G | 0029 | 3c |
| M | Impor Jira + Linear (+ Trello mengisi `import_ref`) | – | 0030 | 3c |
| N | E2E menyeluruh, uji beban, uji rollback, Reality Checker | semua | – | tiap sub-plan + akhir |

Tiap blok BE lalu FE. Nomor migrasi tetap seperti di atas walaupun sub-plan dikerjakan paralel (pola desain 2 §5.0.1). Aturan lane untuk nomor migrasi dan kenaikan protokol: G64 dan §9.

#### 5.0.2 Rencana migrasi

| No. | Nama | Isi | `down` |
|---|---|---|---|
| 0024 | `drop_email_notifications` | Hapus trigger `users_email_notifications_sync`, fungsinya, dan kolom `users.email_notifications` (desain 2 §5.0.2). Kode Fase 2 sudah tidak membacanya. | Kolom kembali `NOT NULL DEFAULT true`, backfill `cardinality(email_notify_kinds) > 0`, trigger dibuat lagi. |
| 0025 | `view_layouts` | CHECK `saved_views.layout` diganti menjadi `IN ('board','list','spreadsheet','calendar','gantt')`. | `UPDATE saved_views SET layout='list' WHERE layout NOT IN ('board','list')`, lalu CHECK lama. |
| 0026 | `analytics_indexes` | Hanya indeks yang terbukti dibutuhkan EXPLAIN pada seed. Kandidat tunggal: `work_items_project_created_idx (project_id, created_at) WHERE deleted_at IS NULL` untuk overview lintas proyek. Analitik per proyek memakai `item_status_history_project_at_idx` dan `item_status_history_item_at_idx` (0008) yang sudah ada; indeks parsial kategori tertutup **tidak** dibuat (duplikat 0008). Bila EXPLAIN tidak membutuhkan kandidat itu, migrasi 0026 berisi komentar saja (nomor tetap dipakai). | Drop indeks bila ada. |
| 0027 | `pages` | Tabel `pages`, `page_revisions` (tanpa `ydoc_state`), `page_mention_log`, `collab_grants`; `notifications.item_id` nullable, `notifications.page_id`, CHECK target biasa (§5.6.1). Indeks GIN, trigram, dan `delete_batch`. | Hapus notifikasi ber-`page_id`, `item_id` kembali `NOT NULL`, drop tabel. |
| 0028 | `api_tokens` | Tabel `api_tokens` (dengan `pw_fingerprint`), `api_token_projects` + indeks `(project_id)`; fungsi `pm_principal_project_ids(uuid, uuid)` (§5.8). | Drop fungsi dan tabel. |
| 0029 | `webhooks` | Tabel `webhooks`, `webhook_deliveries` (§5.9.2); kolom `project_events.actor_kind text NULL CHECK IN ('member','requester','system')` dan `project_events.actor_via text NULL CHECK IN ('api')` (G62). Tanpa backfill. | Drop tabel dan kedua kolom. |
| 0030 | `import_refs` | `work_items.import_source text NULL CHECK IN ('jira','linear','trello')`, `work_items.import_ref text NULL`, CHECK `(import_source IS NULL) = (import_ref IS NULL)`, indeks unik parsial `(project_id, import_source, import_ref) WHERE import_ref IS NOT NULL` (termasuk item terhapus lunak, G51). | Drop indeks dan kolom. |

Semua `CREATE INDEX` dan CHECK biasa: golang-migrate menjalankan satu berkas sebagai satu transaksi, sehingga `CONCURRENTLY` maupun `NOT VALID` + `VALIDATE` di berkas yang sama tidak ada gunanya. Tabelnya berukuran puluhan ribu baris dan kuncinya berlangsung hitungan detik saat api start. Test `TestFase3MigrationsOnLiveData` (DB uji dengan data Fase 2 berisi notifikasi, view, item, event) menjalankan up → down → up tanpa kehilangan baris Fase 2.

Kolom `project_events.actor_kind/actor_via` ditambahkan pada tabel log yang besar, tetapi sebagai kolom nullable tanpa default, jadi tanpa tulis ulang tabel. Baris tanpa nilai (ditulis sebelum 0029 atau oleh image Fase 2) dibaca: `actor_user_id` ada → `member`, selain itu → `system`.

#### 5.0.3 Protokol 4, snapshot, dan event baru

- `events.ProtocolVersion = 4`; web `PROTOCOL_VERSION = 4`. Kenaikan api dan web di-merge ke `feat/fase-3` dalam **satu** merge (G64): tugas pertama blok G menyiapkan api, tugas web pertama 3b menaikkan web, dan keduanya masuk bersama. Tidak ada E2E di `feat/fase-3` di antara keduanya (pola F16).
- **Snapshot** (`projects.Snapshot`) mendapat `pages`: DTO metadata halaman yang tidak terhapus (§5.6.2), tanpa isi. Diambil dalam transaksi REPEATABLE READ yang sama. Query daftar halaman memakai kolom eksplisit tanpa `ydoc_state`/`content`/`content_text` (test seperti `lean_test.go`).
- **Tipe event baru:** `page.created`, `page.updated`, `page.deleted` (payload `{"id"}`), `page.restored` (payload DTO metadata). `page.updated` membawa DTO metadata ditambah `fields`: daftar `"title"`, `"parent"`, `"order"`, `"content"` yang berubah.
- **Simpan isi digabung** (G69): simpan dari collab hanya meng-emit `page.updated` dengan `fields:["content"]` bila `content_updated_at` lama lebih tua dari 60 detik. `version`/`content_rev` tetap naik di setiap simpan dan event berikutnya membawa nilai terbaru. Lima halaman yang diketik bersamaan menghasilkan ≤ 5 event per menit, bukan ±150, sehingga tab papan yang tertidur tidak cepat melewati `maxReplay = 1000` (`realtime/handler.go`). Indikator "Tersimpan" di editor tidak bergantung pada event proyek: collab mengirim pesan stateless `{"type":"saved","content_rev":n}` ke koneksi dokumen setelah Go menjawab 200.
- **Aktor event** (G62): `events.Event` mendapat `ActorKind` dan `ActorVia`. `items.EmitItemChange`, emitter komentar, dan emitter lain mengisinya dari `items.Actor.Kind` yang sudah ada; `ActorVia = "api"` bila `auth.User.Token != nil` di konteks request. Kolomnya baru ada sejak 0029 (3c); sebelum itu `Emit` tidak menulisnya.
- **Tidak menjadi event proyek:** token API, konfigurasi webhook, view pribadi (sudah), dan isi halaman (isi hanya lewat collab). Konfigurasi webhook sengaja tidak pernah ditulis ke `project_events`, supaya URL dan status webhook tidak terkirim ke anggota lain maupun ke webhook itu sendiri.
- **Tabel, Kalender, Gantt, Analitik tidak menambah event.** Ketiganya membaca `items`, `relations`, `statuses`, `cycles`, `modules` yang sudah ada di store.
- `ProjectSync` (web `src/lib/sync/ProjectSync.ts`):
  - `SyncState.pages: Map<string, PageMeta>` dan `fase3: boolean` (= `snapshot.protocol >= 4`);
  - `page.created`/`page.restored`/`page.updated` → `pages.set` dengan penjaga versi (versi event ≤ versi lokal diabaikan) dan tombstone `deletedPages` seperti `deletedItems`;
  - `page.deleted` → hapus dan simpan tombstone;
  - toast realtime tidak muncul untuk `page.updated` dengan `fields` hanya `["content"]`; judul baru dan halaman baru memakai toast biasa.

#### 5.0.4 Keamanan tab lama dan rollback

| Perubahan | Tab lama (protokol 3) terhadap api Fase 3 | api di-rollback ke image Fase 2 (DB sudah 0030) |
|---|---|---|
| Protokol 4, `snapshot.pages`, `page.*` | Bilah "Versi baru…"; event diabaikan | Halaman tidak tersedia (rute 404); isi tetap di DB |
| Layout view `spreadsheet`/`calendar`/`gantt` | `layoutOf` jatuh ke layout bawaan; view itu menampilkan chip "Diubah" (diterima) | api Fase 2 mengembalikan view apa adanya; web Fase 2 jatuh ke layout bawaan |
| Notifikasi halaman (`item_id` NULL) | Daftar Fase 3 memberi `item_id`/`item_key`/`item_title` = `""` (bukan null, G27) sehingga bundle lama tidak crash; tautannya membuka proyek | Query Fase 2 memakai `JOIN work_items … ON w.id = n.item_id` (inner), jadi notifikasi halaman tersembunyi. `MarkAllNotificationsRead` ikut menandainya; tidak berbahaya. Email mention halaman yang masih antre dibatalkan worker mail Fase 2 ("notifikasi tidak ada"); diterima |
| `users.email_notifications` dihapus (0024) | – | Kode Fase 2 tidak membacanya (desain 2 ruling b). Image 1.1 akan gagal login → rollback ke 1.1 tidak didukung |
| Token API | – | Semua request `Bearer` mendapat 401 dari `RequireUser` Fase 2 (tidak ada cookie). Skrip berhenti selama jendela rollback (README). Reset password oleh image Fase 2 mengganti `password_hash`, sehingga `pw_fingerprint` tidak cocok dan token user itu mati saat maju lagi tanpa kode rekonsiliasi (G72). Nonaktif lalu aktif kembali **di dalam** jendela rollback tidak mencabut token; diterima dan dicatat di README |
| Webhook | – | Tidak ada pengiriman. `events.Prune` Fase 2 tidak mengenal kursor dan bisa memangkas event yang ditahan. Saat maju lagi, worker mendeteksi kursor < `MinRetainedEventSeq − 1` dan mencatat gap `reason='pruned'` (§5.9.6). Event yang ditulis image Fase 2 tidak punya `actor_kind` (dibaca menurut §5.0.2) |
| `collab` | – | Container dimatikan (`up -d --remove-orphans` dengan compose Fase 2); edit yang belum tersimpan: lihat G21. Baris `collab_grants` dibiarkan dan kedaluwarsa sendiri |
| `work_items.import_*` | – | Diabaikan (sqlc memakai daftar kolom eksplisit) |
| Item hasil impor dengan `created_at` lama | – | Tidak berpengaruh |
| Web Fase 2 terhadap api Fase 3 (langkah pertama rollback) | – | Bilah "Versi baru…" tetap tampil sampai api di-rollback; jendela ini harus beberapa menit saja |

**Rekonsiliasi saat maju lagi** (api start dan job `webhook-housekeeping`): deteksi gap webhook; tidak ada perbaikan data lain karena image Fase 2 tidak menulis tabel Fase 3.

#### 5.0.5 Konstanta, job, dan kunci advisory baru

Kunci advisory di rentang `0x706d_00xx`, didaftarkan di `api/internal/jobs/prune.go`:
- `0x706d_0006` `page-housekeeping`, tiap 6 jam: purge halaman terhapus > 30 hari, pangkas `page_revisions` (> 30 hari atau > 200 per halaman, sisakan minimal satu), pangkas `page_mention_log` > 1 hari, hapus `collab_grants` yang kedaluwarsa;
- `0x706d_0007` kunci **sesi** pemimpin `webhook-worker` di koneksi pool khusus yang dipegang lama (§5.9.3). Koneksi ini mengurangi `pool_max_conns=20` secara permanen; dicatat di doc comment;
- `0x706d_0008` `webhook-housekeeping`, tiap 10 menit: cek ulang akses pemilik, deteksi gap, pangkas `webhook_deliveries` (100 terakhir per webhook);
- `0x706d_0009` `token-housekeeping`, harian: hapus baris `api_tokens` yang dicabut atau kedaluwarsa lebih dari 30 hari (termasuk `last_used_ip`), G67;
- `0x706d_0015` dua-kunci: batas 20 token aktif per user (pola `0x706d_0011`);
- `0x706d_0016` dua-kunci: batas mention halaman per aktor (G82).

`events.Prune` diubah untuk menghormati kursor webhook (§5.9.6). Retensi dasar tetap `jobs.EventRetention` 30 hari.

**Urutan shutdown** (`cmd/api/main.go`): listener internal ikut `Shutdown` bersama server publik; worker webhook, `collab.Notifier`, dan `webhooks.Notifier` masuk errgroup `workers` dan berhenti sebelum `pool.Close`. Worker webhook berhenti di antara POST (tidak memotong POST yang sedang berjalan), sehingga tidak ada kursor yang setengah maju.

#### 5.0.6 Data uji dan alat ukur

`api/cmd/seedsearch` diperluas menjadi seed "fase3" (tetap hanya ke DB uji, penjaga localhost di paket `search`, F11):
- 1 proyek **1.200 item terbuka** dengan `start_date`/`due_date` tersebar ±90 hari, 300 relasi `blocks`, 150 sub-task;
- 10.000 item total di 10 proyek (3 privat), 60.000 baris `item_status_history` dalam 12 bulan, 12 siklus berakhir;
- 200 halaman dengan teks total 5 MB, dan simulasi 30 hari simpan collab untuk 5 halaman sibuk.

Yang dilaporkan bersama angka performa: ukuran `page_revisions` setelah simulasi 30 hari, perkiraan WAL per editor aktif per jam (setiap simpan menulis ulang `ydoc_state` + `content` + `content_text` di TOAST), dan jumlah event `page.updated` per menit.

`scripts/perf-board.sh` mendapat mode `--layout spreadsheet|calendar|gantt` untuk gerbang performa §8 (production build, Chromium, CPU throttling 1×).

#### 5.0.7 Fondasi web bersama (G74, G90, G93)

- **CSP seluruh aplikasi** (`web/next.config.ts`/middleware Next): `default-src 'self'; script-src 'self' 'nonce-{acak per request}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' wss://{DOMAIN}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. `themeInitScript` memakai nonce. Rute `/r/*` mempertahankan CSP-nya yang lebih ketat. Dikerjakan di blok A (sebelum Halaman ada), dengan E2E bahwa semua layar Fase 1–2 tidak memunculkan pelanggaran CSP di konsol.
- **Komponen keadaan bersama** (`web/src/components/ui/LoadFailed.tsx`, `EmptyState.tsx`): `LoadFailed({ title, hint?, onRetry })` (`role="alert"`, judul `font-semibold text-text`, tombol secondary **Coba lagi**) dan `EmptyState({ icon, text, action? })` (bingkai putus-putus, ikon `size-6 text-muted`). Skeleton memakai `bg-muted/20 motion-reduce:animate-none`. Semua layar baru memakainya.
- **Copy gagal tab Task** untuk kelima tata letak (termasuk Papan dan Daftar yang ada): **"Task tidak bisa dimuat."** + "Periksa koneksi Anda, lalu coba lagi." + **Coba lagi**. Pita resync: "Gagal memuat ulang task. Mencoba lagi…".
- **Token warna baru** (terang dan gelap, `web/src/styles/tokens.css`):
  - `--cat-backlog`, `--cat-unstarted`, `--cat-started`, `--cat-review`, `--cat-awaiting`, `--cat-done`, `--cat-cancelled`: masing-masing ≥ 3:1 terhadap `--surface` (WCAG 1.4.11), bisa dibedakan untuk deuteranopia (diperiksa validator palet). Selesai dan Dibatalkan diredam dengan opacity 0,55; Dibatalkan ditambah pola garis miring;
  - `--chart-1` (dibuat/committed), `--chart-2` (selesai/completed), `--chart-3` (dibatalkan, garis), `--chart-grid` (= `--border`);
  - `--surface-muted` (terang `#f1f1f7`, gelap `#181925`) untuk akhir pekan Kalender dan arsiran Gantt.
  - Bar Gantt dan grafik **tidak pernah** memakai `status.color` atau `label.color` sebagai isi. Warna label hanya titik 10 px di samping nama (pola `FilterBar`). Setiap seri juga diberi label langsung (WCAG 1.4.1).
- **Label kategori disatukan:** `CATEGORY_LABEL` (`lib/statuses.ts`) dan `CATEGORY_NAME` (`lib/filter.ts`) memakai satu daftar: Backlog · Belum dimulai · Sedang dikerjakan · Review · Menunggu Konfirmasi · Selesai · Dibatalkan.
- **Bilah sistem** (`lib/sysbar.ts`, G93): `reconnecting` → "Menyambung ulang… Data akan diperbarui otomatis."; `offline` → "Anda sedang offline. Data diperbarui lagi saat koneksi kembali." Kata "Halaman" tidak lagi dipakai untuk "halaman web" di copy mana pun ("Jangan tutup tab ini.").

### 5.1 Tata letak: pengalih, toolbar, dan view tersimpan

**Nilai dan URL** (G2): `view=board|list|spreadsheet|calendar|gantt`. Label UI: **Papan · Daftar · Tabel · Kalender · Gantt**. `layoutOf` (`web/src/lib/views.ts`) menerima kelima nilai; nilai lain jatuh ke bawaan (Daftar di HP, Papan di atasnya). Parameter khusus tata letak:
- Kalender: `cal=YYYY-MM` (bulan yang dilihat; tanpa parameter = bulan ini WIB);
- Gantt: `gz=day|week|month` (bawaan `week`);
- Tabel: tidak ada (kolom yang ditampilkan disimpan per perangkat, G3).

Parameter ini tidak disimpan di view dan tidak dibandingkan oleh `isViewModified`.

**View tersimpan:** `saved_views.layout` menerima lima nilai (0025). `api/internal/views` memperluas validator layout. `SaveViewDialog` menyimpan layout yang sedang dipakai. Filter, urutan (`sort=`), dan `sv=` berlaku sama di kelima tata letak. Tabel memakai urutan lewat header kolomnya; Kalender dan Gantt mengabaikan `sort` (urutan ditentukan tanggal) tanpa membuang parameternya. `ListSortControl` hanya tampil di Daftar.

**Pengalih** (`web/src/components/board/ViewToggle.tsx` menjadi `LayoutSwitcher`, aria-label "Tata letak"):
- **≥ 1280 px:** segmented control berlabel teks (ikon + kata).
- **768–1279 px:** segmented control ikon saja, nama tetap sebagai nama aksesibel, tooltip berisi nama dan shortcut.
- **< 768 px:** satu tombol 44 px berikon tata letak aktif membuka menu "Tata letak" berisi lima pilihan dengan centang. Gantt di HP berlabel "Gantt (hanya lihat)".

**Toolbar per tata letak** (aturan tata letak; dicek UI Designer di 768, 1024, dan 1280 px):
- Baris 1 toolbar Fase 2 tetap: Tampilan · Cari · Filter · Hapus filter.
- Kontrol khusus tata letak duduk di baris yang sama dengan jumlah task dan pengalih, rata kanan, urutannya [kontrol khusus] [jumlah] [pengalih]. Chip filter aktif mengalir di baris itu juga (perbaikan M2 Fase 2). Tidak ada kontrol khusus yang boleh menambah baris toolbar keempat di 768–1279.
- **Tabel:** tombol **Kolom**. Di < 1280 hanya ikon `Columns3` dengan nama aksesibel; di HP masuk menu ⋯ toolbar sebagai "Kolom…" yang membuka sheet.
- **Kalender:** navigasi bulan **tidak** di toolbar, tetapi menjadi header grid: "‹ Desember 2026 › **Hari ini**". Di < 1280 tombol baki "Tanpa tenggat (12)" ada di ujung kanan header grid.
- **Gantt:** radiogroup Skala dan **Hari ini** ada di header linimasa. Di HP Skala menjadi select "Skala: Minggu".

**Membuat task** (G86): Tabel, Kalender, dan Gantt memakai komponen `QuickAdd` yang sama dengan Daftar (`data-quick-add`, token cepat sama), sehingga `N`, perintah palette "Buat task baru", dan `EmptyProject` bekerja tanpa perubahan.
- Tabel: baris input lengket di bawah header, placeholder "Tambah task… (Enter)".
- Kalender: input di atas grid. Setiap sel hari punya tombol "+" (aria-label "Tambah task bertenggat {Sel, 22 Des}"; muncul saat hover atau fokus, selalu terlihat di layar sentuh) yang membuka input cepat dengan `due_date` terisi.
- Gantt: input di atas panel kiri. Task baru tanpa tanggal masuk ke "Belum dijadwalkan".
- Proyek arsip: tanpa input cepat (pola papan).

**Shortcut baru** (daftar `G lalu …` di `src/lib/shortcuts.ts`): G lalu S (Tabel), G lalu K (Kalender), G lalu J (Gantt, "jadwal"), G lalu H (Halaman), G lalu R (Analitik; di luar proyek membuka `/analytics`). G lalu B / G lalu L tetap.
- **Overlay `?`:** grup "Navigasi (G lalu …)" diurutkan sesuai tab: Papan, Daftar, Tabel, Kalender, Gantt, Siklus, Modul, Intake, Halaman, Analitik, Arsip, Inbox. Grup baru **"Tabel"** (panah pindah sel, Enter/F2 ubah sel, Esc batal, Ctrl+Home/End) dan **"Gantt"** (§5.4).
- **Palette** (`components/palette/commands.ts`): kata kunci "Ke Daftar" menjadi `"list baris"` (bukan `"list tabel"`). Perintah baru dengan kata kunci: "Ke Tabel" `"spreadsheet sheet"`, "Ke Kalender" `"tenggat bulan calendar"`, "Ke Gantt" `"jadwal timeline linimasa"`, "Ke Halaman" `"pages wiki dokumen catatan"`, "Ke Analitik" `"laporan statistik grafik"`. Di luar proyek: "Ke Analitik semua proyek". Di dalam proyek yang tidak diarsipkan: "Halaman baru". Global: "Dokumentasi API".

**Hook tulis bersama:** `useItemPatcher(sync)` di `web/src/components/item/useItemPatch.ts` mengembalikan `(itemId, patch) => Promise`, berbagi jalur dengan `useItemPatch` (cmid, optimistic patch di `ProjectSync`, `confirm`/`rollback`, pesan error api). Status selalu lewat `useMoveItem` + `useWorkflowDialogs` (dialog Menunggu Konfirmasi, Batalkan, Tutup tanpa konfirmasi tetap muncul).

**Proyek arsip** (`useRouteArchived`): ketiga tata letak baru hanya-baca; kontrol edit tidak dirender, sel tampil sebagai teks.

### 5.2 Tabel (spreadsheet)

**Data:** `state.items` yang lolos `filterItems(spec, matchCtx)` (item di papan saja: tanpa intake, tanpa arsip), diurutkan dengan `sortListRows` (urutan URL `sort=`) atau urutan papan bila tidak ada.

**Kolom** (`web/src/components/sheet/columns.ts`):

| Kolom | Isi | Edit | Urut |
|---|---|---|---|
| Kode | `BIL-142`, tautan ke panel | – (selalu terlihat, beku) | `key` |
| Judul | teks | input teks | `title` |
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

Bawaan yang terlihat: Kode, Judul, Status, Prioritas, Penerima tugas, Tenggat, Estimasi. Tombol **Kolom** (§5.1) membuka popover centang "Tampilkan kolom" + "Kembalikan bawaan". Pilihan disimpan di `localStorage` per user per proyek (G3).

**Urut lewat header:** header kolom yang bisa diurutkan adalah tombol dengan `aria-sort`. Klik bergiliran naik → turun → urutan papan, dan menulis `sort=` (sama dengan `ListSortControl`).

**Grid dan virtualisasi:**
- `@tanstack/react-virtual` untuk baris (tinggi tetap 40 px desktop, 44 px HP), overscan 10. DOM tidak pernah memuat lebih dari ±60 baris. Kolom tidak divirtualisasi (≤ 15).
- Header lengket; kolom Kode (dan Judul di ≥ 768 px) beku di kiri; gulir horizontal untuk sisanya.
- Pola **ARIA grid**: `role="grid"`, `aria-rowcount` = jumlah baris + 1, `aria-colcount`, setiap baris `aria-rowindex` absolut, sel `role="gridcell"`, roving `tabindex`.
- **Keyboard** (pola ARIA grid):
  - grid adalah **satu** tab stop: Tab dan Shift+Tab keluar dari grid, dan kembali ke sel terakhir yang difokus;
  - panah memindah fokus sel (dan menggulir virtualizer); Home/End awal/akhir baris; Ctrl+Home/End awal/akhir tabel;
  - Enter atau F2 membuka editor sel; Esc menutupnya;
  - **di dalam editor yang terbuka:** Tab menyimpan lalu membuka sel berikutnya di baris yang sama, Shift+Tab ke sel sebelumnya, Enter menyimpan lalu turun satu baris (konvensi spreadsheet);
  - Enter atau Space pada sel Kode membuka panel;
  - karakter yang diketik pada sel yang difokus tidak membuka editor dan tidak memicu pintasan satu tombol (`N`, `G lalu …`): grid memberi `data-shortcut-block` dan `isShortcutBlocked` menghormatinya.
- Satu editor terbuka sekaligus. Mengedit tidak memblokir pembaruan realtime baris lain. Bila isian yang sedang diedit berubah dari jarak jauh, draf lokal tetap dipegang, dan di bawah editor tampil teks kecil "{Budi} baru saja mengubah isian ini. Simpan untuk menimpanya, atau Esc untuk memakai nilai baru." Penyimpanan mengirim **hanya** isian itu (spec §8.2, perubahan terakhir menang per isian).
- Perubahan oleh orang lain memakai `flashRemote` pada baris (garis tepi aksen 1,5 detik, spec §6.5).
- Tanpa edit massal, tempel banyak sel, atau isi-ke-bawah di Fase 3 (G4).

**Error:** penyimpanan gagal → sel kembali ke nilai server, pesan api tampil di snackbar aksi "Perubahan tidak tersimpan: {pesan}" (komponen snackbar Fase 2, bukan toast realtime). 409 `item_archived`/`project_archived` → baris keluar dari tabel lewat event.

**Tata letak per lebar:**
- **1440:** semua kolom bawaan muat tanpa gulir horizontal; tombol **Kolom** berlabel teks.
- **1024:** Kode + Judul beku (Judul 280 px), sisanya digulir horizontal; tombol **Kolom** ikon saja.
- **390:** hanya Kode (72 px) beku, Judul 200 px, sisanya digulir. Ketuk sel yang bisa diedit membuka editor dalam `Dialog variant="sheet"` berjudul "Ubah {Kolom} · {KEY}" (mis. "Ubah Tenggat · BIL-142"). Ketuk sel Kode membuka panel. Sel hanya-baca (Induk, Lampiran, Dibuat, Diperbarui) tidak berbentuk tombol dan tidak bereaksi. Tidak ada navigasi panah. Baris 44 px.

**Copy:**

| Keadaan | Teks |
|---|---|
| Memuat | skeleton 12 baris dengan header (tanpa teks) |
| Proyek kosong | komponen `EmptyProject` yang ada (input cepat Tabel menjadi tempat mengetik) |
| Filter tanpa hasil | `NoFilterMatches` yang ada ("Tidak ada task yang cocok dengan filter." + **Hapus filter**) |
| Gagal memuat | `LoadFailed` "Task tidak bisa dimuat." + "Periksa koneksi Anda, lalu coba lagi." + **Coba lagi** (§5.0.7) |
| Simpan gagal | "Perubahan tidak tersimpan: {pesan api}" |
| Popover kolom | judul "Tampilkan kolom", tombol "Kembalikan bawaan" |
| Pengumuman live region | "Tenggat BIL-142 dipindah ke Sel, 22 Des." |

**Anggaran** (§8): 1.200 baris, render pertama ≤ 150 ms setelah snapshot siap; gulir 5 detik tanpa long task > 50 ms; ketik/pilih → nilai baru tampil ≤ 50 ms (optimistic); tersinkron ke browser lain < 1 detik.

### 5.3 Kalender

**Data:** item terfilter yang punya `due_date` di rentang 6 minggu yang terlihat. Item ditempatkan **di tanggal tenggatnya saja** (G5); tanggal mulai tidak dipakai Kalender (bentang ada di Gantt). Minggu mulai Senin (G7), tanggal WIB (`useTodayWIB`).

**Interaksi (desktop/tablet ≥ 768 px):**
- Grid bulan 7 × 6 dengan header grid "‹ Desember 2026 › **Hari ini**" (§5.1; ‹ › beraria-label "Bulan sebelumnya"/"Bulan berikutnya"). Sel hari ini diberi lingkaran aksen; akhir pekan berlatar `--surface-muted` (§5.0.7).
- **Aksesibilitas grid:** grid `role="grid"`, setiap sel `role="gridcell"` dengan aria-label "{Sel, 22 Des}, {3} task"; panah memindah antar-hari, Enter membuka daftar hari itu.
- Chip task: emoji tipe, kunci, judul terpotong; task berkategori Selesai/Dibatalkan diredam dengan ✓; task yang lewat tenggat dan belum selesai bertepi `--danger` **dan** ikon `AlertCircle` 12 px dengan teks sr "lewat tenggat". Maksimal 3 chip per sel, lalu "+5 lainnya" membuka popover daftar hari itu dengan chip yang sama (bisa diseret, punya menu ⋯).
- **Geser** chip ke hari lain (dnd-kit `DndContext`, sensor pointer + keyboard; di layar sentuh tekan lama 250 ms) → `PATCH {due_date}`. Bila tenggat baru jatuh sebelum `start_date`, tanggal mulai ikut bergeser dengan selisih yang sama sehingga durasi tetap (G6); keduanya dikirim dalam satu PATCH, lalu muncul snackbar "Tanggal mulai BIL-142 ikut dipindah ke {18 Des} supaya durasinya tetap." + **Urungkan** (mengembalikan kedua tanggal dalam satu PATCH). Validasi server tetap (`invalid_dates`).
- **Pengumuman seret** (pola `Board.tsx`): mulai "Mengangkat {KEY} {judul}."; di atas sel "{KEY} di {Sel, 22 Des}." atau "{KEY} di baki Tanpa tenggat."; batal "Pemindahan {KEY} dibatalkan."; lepas "Tenggat {KEY} dipindah ke {Sel, 22 Des}." atau "Tenggat {KEY} dihapus.".
- **Baki "Tanpa tenggat (12)":** daftar task terfilter tanpa tenggat (virtualized, maks. 500 ditampilkan + kotak cari).
  - ≥ 1280 px: kolom kanan tetap;
  - 768–1279 px: **panel samping non-modal** 280 px tanpa overlay yang menggeser grid; tombol "Tanpa tenggat (12)" di header grid dengan `aria-expanded`. (Sheet modal tidak dipakai karena chip di dalamnya tidak bisa diseret ke grid di belakangnya.)
  - Seret dari baki ke hari → mengisi tenggat. Seret chip ke baki → tenggat dikosongkan (tanggal mulai tetap).
  - Setiap baris baki punya menu ⋯ "Atur tenggat…" (input tanggal) sebagai alternatif tanpa seret (WCAG 2.5.7).
- Alternatif keyboard dan non-seret untuk chip: menu ⋯ "Pindah ke tanggal…" (input tanggal) dan "Hapus tenggat". Klik chip membuka panel task.
- Proyek arsip: tanpa seret, tanpa baki, tanpa tombol "+".

**HP (< 768 px):** mode **agenda**: pemilih bulan ringkas di atas (strip minggu yang bisa digeser + ‹ ›, keduanya 44 px), lalu daftar hari yang punya task ("Sel, 22 Des" sebagai header lengket, baris task 44 px). Tanpa seret; ubah tenggat lewat panel. Tombol "Tanpa tenggat (12)" membuka sheet daftar (di HP tidak ada seret, jadi sheet modal aman).

**Copy:**

| Keadaan | Teks |
|---|---|
| Proyek kosong | `EmptyProject` |
| Filter aktif tanpa hasil | `NoFilterMatches` (menggantikan bilah "Tidak ada task bertenggat…") |
| Bulan tanpa task bertenggat, tanpa filter (desktop) | bilah tipis di atas grid: "Tidak ada task bertenggat di bulan ini." |
| Agenda kosong (HP) | "Tidak ada task bertenggat bulan ini." |
| Baki kosong | "Semua task sudah punya tenggat." |
| Memuat | skeleton grid bulan |
| Gagal | `LoadFailed` "Task tidak bisa dimuat." (§5.0.7) |
| Overflow | "+{n} lainnya" (aria-label "{n} task lain pada {tanggal}") |

**Anggaran:** ganti bulan ≤ 100 ms dengan 1.200 item di store; lepas seret → chip di tempat baru ≤ 50 ms; browser lain < 1 detik.

### 5.4 Gantt

**Baris:** item terfilter, urut menurut `start_date` (lalu `due_date`, lalu urutan papan). Sub-task tampil terindentasi tepat di bawah induknya bila induk ikut lolos filter; bila tidak, ia tampil di tingkat atas dengan "↳ BIL-140". Bagian lipat terpisah di bawah: **"Belum dijadwalkan (8)"** untuk item tanpa kedua tanggal, dengan aksi "Jadwalkan" (mengisi mulai = hari ini, tenggat = hari ini + 4 hari kerja), lalu snackbar "BIL-142 dijadwalkan {12–18 Des}." + **Urungkan**.

**Bentuk bar:**
- mulai + tenggat → bar dari awal hari mulai sampai akhir hari tenggat (inklusif);
- hanya tenggat → belah ketupat (milestone) di tanggal tenggat;
- hanya mulai → bar satu hari dengan ujung kanan bergradasi pudar (tooltip "Belum ada tenggat").

Warna bar menurut **kategori** status lewat token `--cat-*` (§5.0.7), bukan `status.color`. Bar Selesai/Dibatalkan diredam (Dibatalkan bergaris miring). Label di dalam/di samping bar: kunci + judul.

**Skala:** Hari (32 px/hari), Minggu (14 px/hari, header per minggu), Bulan (4 px/hari, header per bulan), di header linimasa (§5.1). Rentang otomatis = min(mulai) − 7 hari … max(tenggat) + 14 hari, dibatasi 3 tahun. Garis vertikal "Hari ini" (WIB), akhir pekan diarsir `--surface-muted` di skala Hari/Minggu. Tombol **Hari ini** menggulir ke garis itu.

**Dependensi "memblokir":**
- Untuk setiap relasi `blocks` A → B (A memblokir B) yang **kedua** ujungnya punya bar di baris yang sedang dirender atau melintasi viewport: panah siku dari ujung akhir A ke awal B. Maksimal 500 panah dihitung per frame; sisanya tidak digambar (bilah info "Sebagian panah tidak ditampilkan. Persempit filter.").
- **Bentrok:** B mulai pada atau sebelum tenggat A, dan A belum Selesai/Dibatalkan → panah `--danger` dan lencana pada B **"Bentrok: mulai sebelum tenggat BIL-140"**. Blocker arsip atau Selesai/Dibatalkan tidak pernah dianggap memblokir (F10).
- Tidak ada penjadwalan otomatis (G8). Siklus relasi yang panjang aman karena hanya pasangan yang digambar, tanpa penelusuran graf (desain 2 §5.2).
- **Membuat dependensi** (bila edit aktif, lihat di bawah): seret dari titik di ujung kanan bar A ke bar B → `POST /api/items/{A}/relations {kind:"blocks", item_id:B}` (G10). Error api (`relation_cycle`, `relation_exists`, `too_many_relations`) tampil di snackbar. Menghapus dependensi lewat panel task (bagian Relasi).

**Edit jadwal** hanya aktif bila lebar ≥ 1024 px **dan** `(pointer: fine)` dan proyek tidak diarsipkan (G9). Di layar sentuh pada lebar berapa pun, Gantt hanya-lihat dengan bilah info yang sama seperti HP.
- seret badan bar → geser mulai dan tenggat bersama (snap per hari);
- seret tepi kiri/kanan → ubah mulai/tenggat; panjang minimal 1 hari;
- satu `PATCH {start_date, due_date}` saat dilepas; selama menyeret hanya pratinjau lokal;
- **keyboard:** bar bisa difokus; ←/→ geser satu hari, Shift+←/→ ubah tenggat, **`[` / `]` ubah tanggal mulai** (−/+1 hari; Alt+panah tidak dipakai karena bentrok dengan Kembali/Maju browser), Enter membuka panel task. Perubahan dikirim 600 ms setelah tombol terakhir. Petunjuknya menjadi `aria-describedby` bar ("←/→ geser, Shift+←/→ ubah tenggat, [ ] ubah tanggal mulai, Enter buka task") dan masuk overlay `?` grup "Gantt". Live region mengumumkan "BIL-142: 15–22 Des".

**Nama aksesibel bar:** "{KEY} {judul}, {15–22 Des}, {8 hari}{, diblokir oleh BIL-140}{, bentrok: mulai sebelum tenggat BIL-140}". Milestone: "{KEY} {judul}, tenggat {Sel, 22 Des}". Setelah membuat dependensi, live region: "BIL-140 sekarang memblokir BIL-142."

**Tata letak per lebar:**
- **1440:** panel kiri 320 px (kunci, judul, penerima tugas) + linimasa; skala bawaan Minggu.
- **1024:** panel kiri 240 px (kunci + judul); skala bawaan Minggu.
- **390:** hanya lihat. Panel kiri 120 px (kunci saja), linimasa digulir horizontal, baris 44 px, ketuk bar membuka panel, radiogroup Skala menjadi select 44 px. Bilah info: **"Di layar ini Gantt hanya untuk melihat. Ubah tanggal lewat panel task."**

**Virtualisasi:** baris lewat `@tanstack/react-virtual` (panel kiri dan linimasa berbagi satu virtualizer vertikal); SVG linimasa hanya menggambar baris terlihat + overscan. Geometri (posisi bar, jalur panah, bentrok) dihitung di `web/src/lib/gantt.ts` (fungsi murni, diuji Vitest).

**Copy:**

| Keadaan | Teks |
|---|---|
| Proyek kosong | `EmptyProject` |
| Filter tanpa hasil | `NoFilterMatches` |
| Tidak ada task berjadwal | `EmptyState` "Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat, atau pakai "Jadwalkan" di bawah." |
| Memuat | skeleton 10 baris bar |
| Gagal | `LoadFailed` "Task tidak bisa dimuat." (§5.0.7) |
| Skala | "Hari · Minggu · Bulan" (radiogroup, aria-label "Skala") |
| Tooltip bar | "BIL-142 · Sen 15 Des – Sel 22 Des · 8 hari" |

**Anggaran:** 1.200 baris, render pertama ≤ 200 ms; selama menyeret tanpa long task > 50 ms; hitung ulang panah ≤ 10 ms per frame untuk viewport; browser lain < 1 detik.

### 5.5 Analitik

**Paket:** `api/internal/analytics` (handler, query, agregasi). Web: `web/src/app/(app)/p/[key]/analytics/page.tsx`, `web/src/app/(app)/analytics/page.tsx`, komponen di `web/src/components/analytics/` (grafik SVG sendiri seperti `BurndownChart`, warna hanya lewat token `--cat-*`/`--chart-*`, §5.0.7).

**Definisi** (semua tanggal WIB, dihitung di Go; G11–G15):
- **Himpunan item:** item proyek yang tidak terhapus dan bukan intake (`intake_state IS NULL OR = 'accepted'`). Distribusi "saat ini" hanya item di papan (tidak diarsipkan). Seri historis (dibuat, selesai) ikut menghitung item arsip.
- **Terbuka** = kategori bukan `done`/`cancelled` (`awaiting_confirmation` terhitung terbuka, sama dengan burndown).
- **Lewat tenggat** = terbuka dan `due_date` < hari ini WIB.
- **Dibuat** per ember = `work_items.created_at` di ember (item impor memakai tanggal aslinya, G46).
- **Selesai** per ember (G11) = jumlah baris `item_status_history` dengan `to_category = 'done'` dan `source <> 'reassign'`, yang kategori baris **sebelumnya** untuk item yang sama ≠ `done` **atau tidak ada** (baris pertama dihitung). Baris `reassign` tidak dihitung dan juga tidak dipakai sebagai pendahulu (F27/F30). Task yang dibuka lagi lalu selesai lagi terhitung dua kali. **Dibatalkan** dihitung sebagai seri sendiri dengan aturan yang sama untuk `cancelled`.
- **Velocity** (G12): untuk 6 siklus terakhir yang sudah berakhir: `committed` = cakupan pada akhir hari pertama (titik awal garis ideal burndown), `completed` = bobot item dalam cakupan yang berkategori **`done`** pada T(hari terakhir). Dibatalkan **tidak** dihitung selesai. Metrik ditentukan **sekali** untuk keenam siklus: `points` bila ada item berpoin di salah satu cakupan, selain itu `count`. `average_last_3` = rata-rata `completed` 3 siklus terakhir. Memakai `cycles.ProgressCache` untuk siklus berakhir.
- **Filter:** analitik proyek menerima spesifikasi filter v1 (`filter=` JSON ter-encode, maks. 8 KiB sebelum decode → 422 `invalid_filter`) atau `sv=<savedViewId>`. `sv` harus view bersama proyek itu atau view pribadi **milik pemanggil**; selain itu 404 `view_not_found` (G84). Item disaring dengan `filter.Match` yang sama dengan Papan. `intake_states` di spesifikasi diabaikan.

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
- Satu query agregat SQL dengan `JOIN pm_principal_project_ids($user, $token) v` (sebelum 3c: `pm_visible_project_ids`). Definisi "Selesai" yang sama dihitung di SQL dengan `LAG(to_category) OVER (PARTITION BY item_id ORDER BY at, id)` atas baris non-`reassign`.

**Progres** (disetujui pemilik; berlaku juga untuk daftar dan halaman Modul, menggantikan ruling F28 yang tidak menghitung arsip):
- Task selesai ÷ semua task, **saat ini**. Task dibatalkan, Intake, dan terhapus tidak dihitung; task selesai yang diarsipkan **dihitung**. Rentang dan filter tidak berlaku.
- Tampilan "68% · 34 dari 50 task"; tanpa task "Belum ada task"; 100% hanya bila semuanya selesai.
- Endpoint proyek: `"progress": {"done", "total", "modules": [{"module_id": "…|null", "name", "done", "total"}]}` (semua modul menurut nama, lalu "Tanpa modul" bila ada task-nya; task dengan beberapa modul dihitung di setiap modul). Overview: `progress_done`/`progress_total` per proyek dan di `totals`.
- Modul: `GET /api/projects/{id}/progress` (`modules`: done ÷ (total − cancelled), arsip termasuk).

**Implementasi query per proyek:** satu transaksi REPEATABLE READ dengan `SET LOCAL statement_timeout = '5s'`:
1. `projects.Require(principal)` (404 untuk proyek tersembunyi; token di luar proyeknya → 403, §5.8);
2. item ramping proyek (kolom seperti `ListProjectItems` + `archived_at`, `created_at`, tanpa `description`/`description_text`), status, label, penerima tugas;
3. baris `item_status_history` proyek dengan `at` dalam rentang (indeks `item_status_history_project_at_idx`, 0008), ditambah **satu baris pendahulu per item** (`SELECT DISTINCT ON (item_id) … WHERE at < $from AND source <> 'reassign' ORDER BY item_id, at DESC`, indeks `item_status_history_item_at_idx`);
4. agregasi di Go (`LAG` per item).

Test paritas: angka "Selesai" per proyek dari endpoint proyek = baris proyek itu di overview, termasuk transisi di tepi rentang.

**Batas dan kesalahan** (G55, G84): 30 permintaan per menit **per user** (bukan per token; `httpx.NewRateLimiter`) → 429 `rate_limited`; timeout → 503 `analytics_timeout` "Analitik terlalu lama dihitung. Persempit rentang atau filter."; filter tidak sah atau > 8 KiB → 422 `invalid_filter`; view tidak ada/tidak terlihat/pribadi milik orang lain → 404 `view_not_found`.

**Tidak realtime** (G13): halaman menampilkan "Diperbarui 10.42 · **Muat ulang**" dan mengambil ulang saat tab kembali difokus bila data > 60 detik. Perubahan filter atau rentang di-debounce 400 ms.

**UI** (tab **Analitik** di header proyek, `/p/[key]/analytics`; tautan sidebar **Analitik** untuk `/analytics`):
- Judul "Analitik". Subjudul: "Ringkasan pekerjaan proyek ini. Task di Intake dan task yang dihapus tidak dihitung."
- Toolbar: rentang "30 hari terakhir · 90 hari (bawaan) · 180 hari · 12 bulan · Pilih tanggal…" ("Pilih tanggal…" membuka dialog dua input tanggal dengan galat inline "Rentang maksimal 366 hari."), ember "Per hari | Per minggu", dropdown **Tampilan** (view tersimpan; memilihnya tidak berpindah ke tab Task, dan "Simpan tampilan" tidak ditawarkan di sini) dan tombol Filter yang sama dengan tab Task (bagian Intake disembunyikan).
- **Kartu angka**, dua kelompok berketerangan: "Terbuka · Lewat tenggat" dengan keterangan `text-xs text-muted` "saat ini", dan "Dibuat · Selesai · Dibatalkan" dengan keterangan rentang ("90 hari terakhir").
- Grafik (masing-masing punya judul, ringkasan teks di atas grafik, dan tombol "Lihat sebagai tabel" 44 px di HP):
  - "Task per kategori" (bar horizontal `--cat-*`, label nilai langsung di bar, nama kategori dari daftar yang disatukan §5.0.7);
  - "Task terbuka per penerima tugas" (bar horizontal, maks. 15 + "Lainnya");
  - "Task terbuka per label" (maks. 15 + "Lainnya"; warna label hanya titik 10 px di samping nama);
  - "Dibuat vs selesai" (kolom berpasangan `--chart-1`/`--chart-2` per ember; Dibatalkan sebagai garis tipis `--chart-3`);
  - "Velocity siklus" (kolom committed/completed per siklus + garis putus-putus rata-rata; catatan "Dibatalkan tidak dihitung selesai.").
- Tooltip bisa digerakkan keyboard (←/→ setelah grafik difokus), pola `BurndownChart`.
- **Lintas proyek** `/analytics`: judul "Analitik semua proyek", subjudul "Hanya proyek yang bisa Anda lihat.", kartu angka total, tabel proyek (Proyek · Terbuka · Lewat tenggat · Dibuat · Selesai). Header yang bisa diurutkan memakai `aria-sort`. Setiap baris adalah **tautan** (bukan `onClick` di `<tr>`) ke `/p/{key}/analytics`. Di 390 kolom Proyek beku dan sisanya digeser.

**Tata letak per lebar:** 1440 grid 2 kolom; 1024 grid 2 kolom (kartu lebih sempit, label sumbu dijarangkan); 390 satu kolom, grafik tinggi 200 px, tabel bisa digeser, rentang menjadi select 44 px.

**Copy keadaan:**

| Keadaan | Teks |
|---|---|
| Memuat | skeleton kartu angka + 5 kartu grafik |
| Kosong (proyek tanpa task) | `EmptyState` "Belum ada task untuk dianalisis." |
| Filter tanpa hasil | `NoFilterMatches` |
| Rentang tanpa data ("Dibuat vs selesai") | "Belum ada data untuk rentang ini." |
| "Task per kategori" kosong | "Belum ada task di papan."; dengan filter: "Tidak ada task di papan yang cocok dengan filter." |
| "Task terbuka per penerima tugas" kosong | "Tidak ada task terbuka."; dengan filter: "Tidak ada task terbuka yang cocok dengan filter." |
| "Task terbuka per label" kosong | "Tidak ada task terbuka yang berlabel."; dengan filter: "Tidak ada task terbuka berlabel yang cocok dengan filter." |
| Velocity tanpa siklus berakhir | "Velocity muncul setelah siklus pertama berakhir." |
| Gagal (belum ada data) | `LoadFailed` "Analitik tidak bisa dimuat." + **Coba lagi** |
| Gagal memperbarui (data sudah tampil) | data lama tetap tampil + pita "Gagal memperbarui. Data dari {10.42}." + **Coba lagi** |
| 429 | pita yang sama berisi pesan api |
| Endpoint tidak ada (api lama, 404 `not_found`) | `EmptyState` "Analitik belum tersedia di server ini." tanpa **Coba lagi** |
| Lintas proyek: memuat / kosong / gagal | skeleton kartu + 6 baris tabel / "Belum ada proyek yang bisa Anda lihat." / "Analitik tidak bisa dimuat." + **Coba lagi** |

**Anggaran:** p95 server `GET /api/projects/{id}/analytics` ≤ 300 ms pada proyek 10.000 item / 60.000 baris riwayat, rentang 12 bulan, dengan dan tanpa filter (dilaporkan juga dengan cache dingin); `GET /api/analytics/overview` ≤ 800 ms pada 10 proyek / 10.000 item. Halaman interaktif ≤ 1 detik setelah navigasi.

### 5.6 Halaman (Pages)

#### 5.6.1 Model data (0027)

**Tabel `pages`:**
- `id uuid PK`, `project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE`;
- `parent_id uuid NULL REFERENCES pages(id) ON DELETE SET NULL` (purge induk tidak pernah gagal karena sub-halaman dari batch lain), CHECK `parent_id <> id`. Satu tingkat (G16): induk tidak boleh punya induk, dicek di Go di bawah kunci proyek;
- `title text NOT NULL DEFAULT ''` (0–200 karakter setelah dipangkas; kosong ditampilkan "Tanpa judul");
- `sort_key text COLLATE "C" NOT NULL` (paket `rank`, urutan per induk, selalu dihitung server);
- `ydoc_state bytea NULL` (state Yjs lengkap; NULL = belum pernah diedit), `content_sha256 bytea NULL` (hash `ydoc_state`, untuk melewati simpan yang tidak mengubah apa pun);
- `content jsonb NULL` (JSON ProseMirror yang **sudah dinormalkan** Go, §5.6.8), `content_text text NOT NULL DEFAULT ''` (teks untuk pencarian dan cuplikan, **≤ 128 KiB**, G70), `content_bytes int NOT NULL DEFAULT 0` (ukuran `ydoc_state`);
- `version bigint NOT NULL DEFAULT 1` (naik pada setiap perubahan metadata **dan** setiap simpan isi), `content_rev bigint NOT NULL DEFAULT 0` (naik pada setiap simpan isi; dasar penjaga monoton, G68);
- `editors_since_revision uuid[] NOT NULL DEFAULT '{}'` (editor sejak revisi terakhir, untuk atribusi revisi);
- `created_by`, `updated_by`, `content_updated_by uuid NULL REFERENCES users(id)`; `created_at`, `updated_at`, `content_updated_at timestamptz`;
- `deleted_at timestamptz NULL`, `deleted_by uuid NULL`, `delete_batch uuid NULL` (halaman dan sub-halamannya yang dihapus bersama);
- `search_vec tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('indonesian', left(content_text, 131072)), 'C')) STORED`. `left()` adalah pengaman kedua di samping batas Go. Kolom generated dihitung ulang pada setiap `UPDATE` baris, jadi batas 128 KiB juga membatasi biaya `PATCH` judul dan simpan di bawah kunci proyek.

Indeks: `(project_id, parent_id, sort_key, id) WHERE deleted_at IS NULL`; GIN `search_vec`; `gin (title gin_trgm_ops)`; `(deleted_at) WHERE deleted_at IS NOT NULL`; `(delete_batch) WHERE delete_batch IS NOT NULL`. Batas 1.000 halaman hidup per proyek (dicek di bawah kunci proyek) → 409 `too_many_pages` "Maksimal 1000 halaman per proyek."

**Tabel `page_revisions`** (G26, revised): `id`, `page_id` (FK CASCADE), `project_id`, `content jsonb`, `content_text text`, `editor_ids uuid[]`, `created_at`. **Tanpa `ydoc_state`** (revisi hanya dipratinjau dan disalin). Indeks `(page_id, created_at DESC)`. Isinya adalah state **sebelum** simpan pemicunya:
- di transaksi simpan, bila `ydoc_state` lama tidak NULL **dan** (revisi terakhir halaman itu lebih tua dari 1 jam **atau** simpan ini memperpendek `content_text` lebih dari 50%), baris `pages` lama disalin sebagai revisi dengan `created_at` = `content_updated_at` lama dan `editor_ids` = `editors_since_revision`, lalu `editors_since_revision` dikosongkan;
- dipangkas setelah 30 hari **dan** paling banyak 200 per halaman (yang tertua dulu), selalu menyisakan minimal satu.

**Tabel `page_mention_log`**: `(page_id, user_id) PK`, `notified_at`, `emailed_at`. Penahan supaya @mention yang diketik, dihapus, lalu diketik lagi tidak mengirim notifikasi atau email berulang (G25, G82). Tanpa indeks tambahan (tabel kecil).

**Tabel `collab_grants`** (G73): `id uuid PK`, `page_id` (FK pages CASCADE), `project_id`, `user_id` (FK users CASCADE), `session_id uuid NOT NULL`, `mode text CHECK IN ('read','write')`, `issued_at`, `expires_at`. Indeks `(page_id, expires_at)` dan `(session_id)`. Ditulis oleh `collab-token`, diperpanjang oleh `check`, dihapus saat akses dicabut, logout, nonaktif, reset password, atau halaman dihapus. Endpoint internal hanya menyentuh halaman yang punya hibah hidup.

**Notifikasi target generik:**
- `notifications.item_id` menjadi nullable; kolom baru `page_id uuid NULL REFERENCES pages ON DELETE CASCADE`;
- `CONSTRAINT notifications_target_check CHECK ((item_id IS NULL) <> (page_id IS NULL))` (CHECK biasa; semua baris lama punya `item_id`);
- indeks `notifications (page_id) WHERE page_id IS NOT NULL`.
- **Query yang diubah ke target generik** (semua di blok G, bersama):
  - `ListNotifications` dan `CountUnreadNotifications` (`queries/notify.sql`): `LEFT JOIN work_items w … LEFT JOIN pages pg …`, proyek = `COALESCE(w.project_id, pg.project_id)` lewat `JOIN pm_visible_project_ids`, target hidup = `w.deleted_at IS NULL` atau `pg.deleted_at IS NULL`. Lencana selalu sama dengan jumlah baris belum dibaca di daftar.
  - `NotificationEmailBlock` (`queries/mail.sql`) dan `mail/worker.go`: join yang sama; alasan batal baru "halaman dihapus". Tanpa ini setiap email mention halaman dibatalkan sebagai "notifikasi tidak ada".
  - `email_outbox` tidak butuh kolom baru.

Image Fase 2 hanya menyisipkan dengan `item_id`, jadi CHECK selalu terpenuhi. Paket `notify` Fase 3 memakai `item_id` bertipe nullable di sqlc.

#### 5.6.2 REST

Paket baru `api/internal/pages`. Izin: membaca = bisa melihat proyek (`projects.Require(principal)`); menulis = `mutation.RequireWrite` (anggota yang bisa melihat proyek yang tidak diarsipkan). Tidak ada halaman privat di dalam proyek (G19). Halaman proyek tersembunyi selalu menjawab 404 `page_not_found` "Halaman tidak ditemukan.", identik byte demi byte dengan halaman yang tidak ada (G1).

**DTO metadata** `PageMeta`: `{id, project_id, parent_id|null, title, sort_key, version, content_rev, has_content, created_by, created_at, updated_by, updated_at, content_updated_by|null, content_updated_at|null}`.

**Urutan:** `POST` dan `PATCH` sama-sama menerima posisi `{after_id?, before_id?}` (saudara di induk tujuan); server menghitung `sort_key` dengan paket `rank`. `sort_key` mentah tidak pernah diterima dari klien. Posisi yang tidak sah (bukan saudara) → 422 `invalid_position` "Posisi halaman tidak valid."

| Endpoint | Request | Respons | Catatan |
|---|---|---|---|
| `GET /api/projects/{id}/pages` | – | `{pages:[PageMeta]}` | Hidup saja (snapshot juga memuatnya) |
| `GET /api/projects/{id}/pages/trash` | – | `{pages:[PageMeta & {deleted_at, deleted_by}]}` | Terhapus ≤ 30 hari, urut `deleted_at DESC` |
| `POST /api/projects/{id}/pages` | `{title?, parent_id?, after_id?, before_id?}` | 201 `{page}` | Emit `page.created` |
| `GET /api/pages/{id}` | – | `{page, content: ProseMirror\|null, mode: "write"\|"read"}` | Isi ternormalisasi; untuk mode baca, token API, dan tautan pencarian |
| `PATCH /api/pages/{id}` | `{title?, parent_id?, after_id?, before_id?}` (Opt) | `{page}` | Perubahan terakhir menang per isian (G17). Emit `page.updated` dengan `fields` |
| `DELETE /api/pages/{id}` | – | 204 | Hapus lunak halaman + sub-halaman (satu `delete_batch`). Hanya pembuat atau admin (G18). Emit `page.deleted` per halaman; hibah halaman itu dihapus; Go memberi tahu collab `evict` setelah commit |
| `POST /api/pages/{id}/restore` | – | `{page, moved_to_top: bool}` | Memulihkan seluruh `delete_batch`. Penulis mana saja. Bila induk masih terhapus dan bukan satu batch, halaman kembali ke tingkat atas (`moved_to_top`). Emit `page.restored` |
| `POST /api/pages/{id}/collab-token` | – | `{token, expires_at, url:"/collab", document:"page:<id>", mode}` | Hanya sesi (bukan token API). Menulis hibah (§5.6.3). 60 per menit per user |
| `GET /api/pages/{id}/revisions` | – | `{revisions:[{id, created_at, editors:[{id,name}]}]}` | Maks. 200 |
| `GET /api/page-revisions/{id}` | – | `{revision:{id, page_id, created_at}, content}` | Pratinjau baca saja; isi ternormalisasi |

**Kesalahan:**
- 404 `page_not_found` (tidak ada, tersembunyi, atau terhapus untuk endpoint selain `restore`/`trash`);
- 409 `project_archived` (tulis di proyek arsip); 409 `too_many_pages`;
- 422 `invalid_page` "Judul halaman maksimal 200 karakter."; 422 `invalid_parent` dengan pesan per kasus: "Sub-halaman tidak bisa punya sub-halaman.", "Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman.", "Induk harus halaman di proyek yang sama."; 422 `invalid_position`;
- 403 `forbidden` "Hanya pembuat halaman atau admin yang bisa menghapusnya.";
- 503 `collab_disabled` "Edit bersama belum diaktifkan di server ini." (collab-token tanpa konfigurasi collab, G50).

**Purge:** job `page-housekeeping` menghapus permanen halaman dengan `deleted_at` > 30 hari (CASCADE ke revisi, hibah, dan notifikasi).

#### 5.6.3 Token collab dan hibah (G73, G81)

`POST /api/pages/{id}/collab-token` (sesi saja), satu transaksi:
1. `projects.Require(principal)`; halaman tidak terhapus;
2. `mode = "write"` bila user bisa menulis (proyek tidak diarsipkan), selain itu `"read"`;
3. upsert `collab_grants (page_id, user_id, session_id, mode)` dengan `expires_at` = sekarang + 12 jam;
4. token = `v1.` + base64url(JSON `{"pid":page,"prj":project,"uid":user,"sid":sessionId,"m":"w"|"r","exp":unix,"jti":acak16}`) + `.` + base64url(HMAC-SHA256(`COLLAB_TOKEN_SECRET`, bagian sebelumnya)); `exp` = sekarang + 60 detik.

collab memverifikasi dalam urutan ini, menolak dengan close 4401 pada kegagalan apa pun:
- tanda tangan HMAC **sebelum** `JSON.parse`, dengan `timingSafeEqual` atas buffer sepanjang sama;
- `exp` (toleransi 5 detik);
- `pid` sama dengan nama dokumen yang diminta;
- `jti` belum dipakai dalam 65 detik terakhir (himpunan di memori);
- setelah `load`, `prj` token sama dengan header `X-Page-Project`.

Token hanya dipakai saat membuka koneksi; `HocuspocusProvider` memanggil fungsi `token` setiap kali menyambung ulang sehingga selalu mengambil token baru (dan hibah baru) dari Go.

#### 5.6.4 Endpoint internal (Go ↔ collab)

**Listener terpisah** di api: `INTERNAL_HTTP_ADDR` (produksi `172.30.81.2:8790`, alamat api di jaringan `collab`; dev `127.0.0.1:8790`). Router chi sendiri, **tidak** dipasang di `/api`, tidak pernah dirute Caddy, tanpa cek Origin dan tanpa sesi. `config.Load` menolak alamat wildcard (`:8790`, `0.0.0.0`, `[::]`) kecuali `127.0.0.1` di dev (G85).

**Rahasia per arah** (G73): collab → Go memakai `Authorization: Bearer <COLLAB_TO_API_SECRET>`; Go → collab memakai `API_TO_COLLAB_SECRET`; penandatangan token collab `COLLAB_TOKEN_SECRET`. Ketiganya ≥ 32 byte dan wajib berbeda (`config.Load` menolak nilai sama atau placeholder). Perbandingan waktu-konstan; salah → 401. Body maks. 6 MiB. Kosong = listener mati dan Halaman berjalan dalam mode baca (G50).

| Endpoint | Request | Respons |
|---|---|---|
| `POST /internal/collab/load` | `{page_id}` | 200 `application/octet-stream` (state Yjs; kosong bila belum pernah diedit) + header `X-Page-Project`, `X-Content-Rev`; 403 `no_grant` bila halaman tidak punya hibah hidup (dicatat `slog.Warn` sebagai peringatan keamanan); 404 tidak ada; 410 `page_deleted` |
| `POST /internal/collab/store` | `{page_id, base_rev, state_b64, content, editor_ids:[uuid], last_editor_id}` | 200 `{content_rev, emitted}`; 403 `no_grant`; 409 `stale_store` `{content_rev, state_b64}`; 410 `page_deleted`; 413 `page_too_large`; 422 `invalid_content`; 503 `page_busy` |
| `POST /internal/collab/check` | `{checks:[{page_id, users:[{user_id, session_id}]}]}` (maks. 500 pasangan) | `{results:[{page_id, users:[{user_id, session_id, mode:"write"\|"read"\|"none"}]}]}` |

**Simpan (`store`)**, satu transaksi dengan `SET LOCAL lock_timeout = '3s'` (G68):
1. kunci baris proyek (`LockProject`, tanpa gerbang arsip, G24), lalu baris halaman; halaman terhapus → 410; kunci tidak didapat dalam 3 detik → 503 `page_busy` (collab mencoba lagi dengan backoff). Timeout klien HTTP collab 10 detik, lebih panjang dari `lock_timeout` + durasi simpan, sehingga Go tidak pernah bekerja untuk request yang sudah ditinggalkan;
2. **hibah:** halaman harus punya hibah `write` hidup → selain itu 403 `no_grant`. `editor_ids` dan `last_editor_id` disaring ke user yang punya hibah `write` hidup untuk halaman ini; yang tidak lolos dibuang dari atribusi, dan bila `last_editor_id` tidak lolos, simpan ini tidak mengirim notifikasi mention sama sekali;
3. **penjaga monoton:** `content_rev` sekarang ≠ `base_rev` → 409 `stale_store` beserta state dan rev terkini. collab menerapkan state DB ke dokumennya (`Y.applyUpdate`, CRDT: idempoten dan komutatif, tidak ada yang hilang) lalu menyimpan ulang dengan `base_rev` baru. Proses collab lama yang masih punya request terbang tidak bisa memundurkan isi;
4. `sha256(state)` = `content_sha256` → 200 tanpa `UPDATE` dan tanpa event (`emitted: false`);
5. validasi: `state` ≤ 2 MiB (G22) → 413; `content` adalah objek JSON ber-`type` dengan kedalaman ≤ 64 dan ≤ 2 MiB → selain itu 422; **normalisasi** (§5.6.8); teks diambil `richtext.PlainText` lalu dipotong ke 128 KiB (G70). Error data dari Postgres (SQLSTATE kelas `22`, `54000`) dipetakan ke 422 `invalid_content`, tidak pernah 500;
6. revisi state lama bila syarat §5.6.1 terpenuhi;
7. `UPDATE pages SET ydoc_state, content_sha256, content, content_text, content_bytes, content_rev = content_rev + 1, version = version + 1, editors_since_revision = editors_since_revision ∪ editor_ids, content_updated_by = last_editor_id, content_updated_at = now() WHERE id = $1 AND content_rev = $base_rev`;
8. notifikasi mention (§5.6.6);
9. `events.Emit` `page.updated` `{…PageMeta, fields:["content"]}` **hanya** bila `content_updated_at` lama lebih tua dari 60 detik (G69); `emitted` di respons memberi tahu collab;
10. setelah commit: dispatcher dibangunkan bila ada event.

**Periksa (`check`)** (G76): untuk setiap (halaman, user, sesi), `mode = "none"` bila sesi sudah tidak ada atau kedaluwarsa, user dinonaktifkan, halaman terhapus, atau user tidak lagi bisa melihat proyek; `"read"` bila proyek diarsipkan; selain itu `"write"`. Hibah pasangan yang hidup diperpanjang 12 jam; yang `none` dihapus.

**Arah Go → collab** (listener internal collab, produksi `172.30.81.3:1235`, rahasia `API_TO_COLLAB_SECRET`):
- `POST /internal/recheck {project_id}`: collab mengumpulkan koneksi halaman proyek itu, memanggil `check`, menutup koneksi yang `mode`-nya turun (write→read atau →none) dengan kode 4403;
- `POST /internal/disconnect {user_id}` atau `{session_id}`: menutup koneksi user (nonaktif, reset password) atau satu sesi (logout);
- `POST /internal/evict {page_id}`: menutup semua koneksi halaman itu (close 4410 membawa nama aktor penghapus) dan membuang dokumen dari memori **tanpa** menyimpan (halaman dihapus).

Pemicunya di Go:
- paket baru `api/internal/collab`, tipe `Notifier` dengan antrean ber-buffer 1.024 dan satu goroutine pengirim (`select … default: drop`; timeout 3 detik per panggilan; gagal dicatat log). Periksa ulang 60 detik menutup celahnya;
- `Notifier` mengimplementasikan `events.Publisher`: `PublishProject` bereaksi pada `project.members_changed`, `project.updated` (privat/arsip), dan `page.deleted`;
- `events.MultiPublisher{hub, collabNotifier, webhooksNotifier}` di `cmd/api/main.go`: setiap anggota dipanggil dengan `recover` sendiri, sehingga panic di satu anggota tidak menghilangkan event untuk anggota lain;
- `members.Disconnector` dan `auth.SessionDisconnector` di `main.go` menjadi komposit hub + collab; logout, nonaktif, dan reset password juga menghapus baris `collab_grants` user/sesi itu di transaksi yang sama.

#### 5.6.5 Pencarian

`GET /api/search` (paket `search`) mendapat array `pages` di respons (G28), diisi dalam transaksi baca yang sama:
- scope `active`: halaman tidak terhapus di proyek tidak diarsipkan; scope `archived`: halaman di proyek arsip; scope `intake`: tidak ada halaman;
- satu statement terpisah dari cabang item: `search_vec @@ tsq` ∪ `title ILIKE` (trigram, q ≥ 3 huruf/angka), `JOIN pm_principal_project_ids($user,$token) v` (sebelum 3c: `pm_visible_project_ids`), `LIMIT 5`;
- `{pages:[{page:{id, title, project_id}, project:{id,key,name,emoji}, match:"title"|"content", snippet:[{text,hit}]|null}]}`; cuplikan `ts_headline` dibatasi 8.192 karakter (pola `headlineMaxChars`), tidak pernah HTML.

Hanya 128 KiB pertama teks halaman yang dapat dicari (G70). Palette menampilkan grup **"Halaman"** di bawah "Task". Isi baru dapat dicari setelah simpan berikutnya (≤ 10 detik setelah berhenti mengetik).

#### 5.6.6 Mention dan notifikasi

- Saat `store`, Go membandingkan `richtext.ExtractMentions` isi baru dengan isi lama. Untuk setiap user yang **baru** disebut, bisa melihat proyek, aktif, bukan `last_editor_id`, dan tidak ada di `page_mention_log` dalam 10 menit terakhir: notifikasi `page_mentioned` dengan aktor = `last_editor_id` yang **sudah divalidasi** hibahnya (G25), lalu log diperbarui.
- **Batas per aktor** (G82): paling banyak 20 notifikasi `page_mentioned` per aktor per jam bergulir (kunci advisory `0x706d_0016`); kelebihannya dilewati dan dicatat `slog` (tanpa PII).
- **Email:** memakai preferensi jenis `mentioned` (G56), paling banyak satu email per (penerima, halaman) per jam (`page_mention_log.emailed_at`); mention berikutnya dalam jam itu hanya notifikasi di aplikasi. Subjek "{Budi} menyebut Anda di halaman "{judul}"", tautan ke halaman, cuplikan 200 karakter teks polos (dari `content_text`, di-escape) di sekitar mention.
- **DTO notifikasi** (`notify.Notification`) mendapat `target: "item"|"page"`, `page_id`, `page_title`. Untuk notifikasi halaman, `item_id`/`item_key`/`item_title` = `""` (G27). `project_key` selalu terisi.
- **Inbox** (`web/src/app/(app)/inbox/page.tsx`, `src/lib/inbox.ts`): baris mengikuti struktur yang ada (frasa aktor + baris target): frasa "Budi menyebut Anda", baris target ikon `FileText` + judul halaman (atau "Tanpa judul"), tautan `/p/BIL/pages/<id>`. Pengelompokan per task menjadi per target.

#### 5.6.7 Server collab

Direktori baru `collab/` (Node 22, TypeScript, `@hocuspocus/server`, `yjs`, `y-prosemirror`; tanpa akses DB):
- **Konfigurasi:** `PORT=1234` (WebSocket di belakang Caddy `/collab`), `INTERNAL_PORT=1235`, `INTERNAL_BIND`, `API_INTERNAL_URL`, `COLLAB_TOKEN_SECRET`, `COLLAB_TO_API_SECRET`, `API_TO_COLLAB_SECRET`, `BASE_URL`. Start gagal bila rahasia < 32 byte, sama satu sama lain, atau masih placeholder `ganti-`.
- **Upgrade:** header `Origin` wajib sama dengan `BASE_URL` (pencegah cross-site WebSocket hijacking).
- **Batas sumber daya** (G77):
  - pra-autentikasi: timeout autentikasi 5 detik, maks. 8 pesan / 64 KiB diantrekan sebelum autentikasi selesai, maks. 20 koneksi pra-auth per IP (header `X-Forwarded-For` dari Caddy saja);
  - per user maks. 10 koneksi; per proses maks. 500 koneksi;
  - per koneksi maks. 30 pesan/detik dan 4 MiB/menit → close 4429; pesan maks. 1 MiB;
  - **sebelum** update diterapkan (`beforeHandleMessage`): perkiraan ukuran state dokumen + ukuran update > 2 MiB → update ditolak, dokumen ditandai penuh, pesan stateless `{"type":"page_full"}`; batas G22 ditegakkan di sini, bukan hanya saat simpan;
  - awareness ≤ 4 KiB per klien dan ≤ 5 update/detik; awareness yang `user.id`-nya tidak sama dengan user koneksi dibuang. Web merender nama dan warna caret dari store anggota berdasarkan `user.id`, bukan dari teks awareness (G81);
  - global: maks. 300 dokumen di memori dan maks. 128 MiB total perubahan belum tersimpan. Bila terlampaui, koneksi **baru** ditolak (close 4503 "Server sedang sibuk"), proses tidak dimatikan dan dokumen yang ada tidak dibuang;
  - `Y.applyUpdate` dibungkus `try/catch`: update rusak → koneksi ditutup 4400, dokumen tidak tercemar.
- **onAuthenticate:** verifikasi token (§5.6.3). Mode `r` → `connection.readOnly = true`. Konteks `{userId, sessionId, projectId, pageId, mode}`.
- **Muat:** `onLoadDocument` → `POST /internal/collab/load`; simpan `content_rev` sebagai `baseRev` dokumen. 403/404/410 → koneksi ditolak (4404).
- **Simpan monoton** (G68): `onStoreDocument` dengan `debounce: 2000`, `maxDebounce: 10000` (G21) hanya menandai dokumen "kotor". Satu penyimpan **single-flight** per dokumen: paling banyak satu `store` berjalan; setiap percobaan (termasuk retry) meng-encode ulang state **saat itu** (`Y.encodeStateAsUpdate(doc)`) dan `yDocToProsemirrorJSON(doc, "default")`, bukan payload yang ditangkap sebelumnya; perubahan yang datang selama simpan berjalan memicu satu simpan lagi sesudahnya. `editor_ids` dikumpulkan dari `onChange` sejak simpan terakhir yang berhasil.
- **Jawaban `store`** (G78):
  - 200 → `baseRev = content_rev`; kirim `{"type":"saved","content_rev":n}` ke semua koneksi dokumen;
  - 409 `stale_store` → terapkan state DB, simpan ulang segera dengan `baseRev` baru;
  - 503, 5xx, jaringan gagal → backoff eksponensial 1, 2, 4 … maks. 60 detik. Setelah 10 kegagalan berturut-turut, klien diberi `{"type":"save_failing"}` (editor menampilkan peringatan, §5.6.9) sambil terus mencoba tiap 60 detik;
  - 413 → dokumen penuh (`page_full`); 422 → tidak dicoba ulang, klien diberi `{"type":"save_rejected"}`; 410 → dokumen dibuang, koneksi ditutup 4410.
  - Dokumen **tidak** di-unload selama ada perubahan yang belum tersimpan, walaupun koneksi terakhir sudah tutup (dibatasi batas global di atas).
- **Periksa ulang** tiap 60 detik (G23, G76): semua tripel (halaman, user, sesi) yang terhubung dikirim ke `/internal/collab/check` (dipecah per 500); koneksi `none` ditutup 4403; koneksi tulis yang menjadi `read` ditutup 4403 (klien menyambung ulang dengan token mode baca).
- **SIGTERM:** berhenti menerima koneksi baru, memaksa simpan semua dokumen kotor (tanpa debounce, tetap single-flight), menunggu jawaban Go maks. 20 detik, lalu keluar. `stop_grace_period: 30s`.
- **Health:** `GET /healthz` di port internal (200 bila server hidup; tidak memanggil api).
- **Log:** tidak pernah mencatat token, isi dokumen, atau URL dengan query.
- **Test** (Vitest): verifikasi token (tanda tangan salah, kedaluwarsa, dokumen lain, `jti` diulang, `prj` berbeda); single-flight (dua pemicu → satu request berjalan, yang kedua membawa state terbaru); api 503 lalu pulih dengan dua simpan tertunda → state terakhir yang tersimpan; 409 → gabung lalu simpan; batas ukuran sebelum apply; update rusak tidak mencemari dokumen; dokumen tidak di-unload selama belum tersimpan; recheck menutup koneksi; flush saat SIGTERM.

#### 5.6.8 Skema editor dan pengerasan render (G74)

**Editor** (`web/src/components/pages/PageEditor.tsx`): TipTap v3 dengan `StarterKit` (paragraf, heading 1–3, daftar berpoin/bernomor, kutipan, blok kode, garis, hard break, tebal/miring/coret/kode/tautan), `Mention` (anggota proyek), daftar tugas, `Collaboration` + `CollaborationCaret` (`@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret`), `@hocuspocus/provider`. Tanpa gambar, tabel, embed (G20).

**Render adalah gerbang yang mengikat**, karena anggota bisa mengirim update Yjs mentah tanpa lewat UI editor:
- `Link.configure({ protocols: ['http','https','mailto'], isAllowedUri, HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' } })`; `href` di luar allowlist dirender tanpa tautan;
- `addAttributes()` setiap node/mark di-override sehingga `class`, `style`, `target`, `rel`, dan atribut `on*` **tidak pernah** dibaca dari dokumen (nilai tetap dari kode);
- Mention dirender hanya dari `id`; nama dicari di store anggota proyek ("Anggota tidak dikenal" bila tidak ada), `label` dari dokumen diabaikan;
- skema ketat yang sama dipakai editor, mode baca, dan pratinjau revisi; node/mark yang tidak dikenal dibuang saat render (teksnya tetap tampil sebagai paragraf).

**Normalisasi di Go** (`richtext.NormalizePageDoc`, dipakai `store`): sebelum ditulis ke `content` (JSON yang dipakai mode baca, revisi, cuplikan email, dan API token):
- hanya node dan mark di daftar izin di atas; node lain diganti paragraf berisi teks anaknya (teks tidak hilang);
- atribut per node/mark dari daftar izin saja: `heading.level` 1–3, `orderedList.start`, `taskItem.checked`, `codeBlock.language` (≤ 20 karakter `[a-z0-9+#-]`), `mention.id` (UUID; `label` dibuang), `link.href` (http/https/mailto, ≤ 2.048 karakter; lainnya: mark dibuang);
- `ydoc_state` tetap utuh supaya tidak ada isi yang hilang.

**CSP seluruh aplikasi** (§5.0.7) adalah lapisan cadangan.

#### 5.6.9 UI Halaman

**Header proyek** (G87): urutan tab **Task · Siklus · Modul · Intake · Halaman · Analitik · Arsip** (`web/src/components/project/ProjectTabs.tsx`), sehingga lencana Intake tetap terlihat di 390 px. Di HP tetap baris chip yang bisa digeser. `ProjectTabsPlaceholder` memakai 7 pil. Pada `status === "error"`, rute `pages`/`analytics` tetap menampilkan semua tab. Tab Halaman disembunyikan bila `fase3` false (protokol < 4). Tab Analitik tidak bergantung pada protokol (3a bisa dirilis sebelum 3b); terhadap api tanpa endpoint analitik tampil `EmptyState` "Analitik belum tersedia di server ini." (§5.5).

**Daftar `/p/[key]/pages`:**
- Judul "Halaman". Subjudul: "Catatan rapat, spesifikasi, dan panduan tim. Diedit bersama secara langsung."
- Tombol **Halaman baru** (membuat "Tanpa judul" lalu membuka editor dengan fokus di judul). Kotak "Cari halaman" (menyaring judul di store, instan).
- Pohon satu tingkat: baris halaman (ikon `FileText`, judul, "Diubah 2 jam lalu oleh Budi"), sub-halaman terindentasi dan bisa dilipat. Seret untuk mengurutkan (dnd-kit sortable; di HP tombol ↑/↓ 44 px di menu ⋯). Menu ⋯ (44 px di HP): **Sub-halaman baru** · **Pindahkan ke…** · **Hapus**.
  - **Pindahkan ke…**: dialog daftar "Tingkat atas" + halaman tanpa induk. Halaman yang punya sub-halaman tidak ditawarkan sebagai tujuan maupun sebagai yang dipindah ke bawah induk, dengan teks bantu "Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman."
  - **Hapus** bagi bukan pembuat/admin tetap terlihat tetapi nonaktif, dengan teks bantu terlihat "Hanya pembuat halaman atau admin yang bisa menghapusnya."
- Baris halaman yang sedang dibuka orang lain menampilkan tumpukan avatar kecil beraria-label "Sedang dibuka oleh Budi, Sari". Sumbernya presence proyek yang sudah ada, bukan collab: pesan dan frame `presence` mendapat kunci opsional `page_id` di samping `item_id` (`api/internal/realtime/presence.go`, `protocol.go`), dan web mengirimnya selama editor halaman terbuka (G29). Server memvalidasi `page_id` milik proyek yang sama, seperti `item_id` (selain itu `error bad_request`). Tab lama mengabaikan kunci itu.
- Tautan "Sampah (3)" di bawah daftar bila ada.
- Proyek arsip: tanpa **Halaman baru**, **Pulihkan**, dan menu ⋯ yang menulis.

**Editor `/p/[key]/pages/[id]`:**
- Kolom baca 760 px di tengah (desktop), selebar layar dengan margin 16 px di HP. HP: tautan kembali "‹ Halaman".
- Remah: "Halaman › {induk} › {judul}".
- Judul: input besar (24 px, tebal), `maxLength={200}`, placeholder "Tanpa judul", disimpan 600 ms setelah berhenti mengetik lewat `PATCH`. Gagal → teks inline "Judul tidak tersimpan: {pesan api}". Judul yang diubah orang lain saat input difokus tidak menimpa draf (pola Tabel).
- **Status sambungan.** Chip editor (live region `aria-live="polite"`, hanya mengumumkan perubahan keadaan) adalah **satu-satunya** pemberitahuan sambungan di rute editor: bilah sistem tidak tampil untuk `reconnecting` di rute ini, tetapi tetap tampil untuk `offline` dan `outdated` (G93).

| Keadaan | Tampilan |
|---|---|
| membuka, belum tersinkron ≤ 3 detik | skeleton judul + 5 baris teks |
| belum tersinkron > 3 detik (collab tidak terjangkau) | isi dari `GET /api/pages/{id}` ditampilkan **hanya baca**, chip "Menyambungkan… Isi ditampilkan hanya baca sampai tersambung." |
| tersambung, tersimpan | "Tersimpan" (dari pesan `saved`) |
| ada perubahan yang belum dikonfirmasi tersimpan | "Menyimpan…" |
| terputus ≤ 30 detik | "Menyambung ulang… Perubahan Anda aman di tab ini." |
| terputus > 30 detik | chip `--warning` "Belum tersambung. Perubahan Anda belum tersimpan; jangan tutup tab ini." |
| offline (`navigator.onLine` false) | "Anda sedang offline. Jangan tutup tab ini sampai tersimpan." |
| simpan gagal berulang (`save_failing`) | banner `--warning` "Halaman ini belum bisa disimpan. Salin isi Anda untuk berjaga-jaga." + **Salin isi sebagai teks** |
| simpan ditolak (`save_rejected`) | banner `--danger` "Perubahan terakhir tidak bisa disimpan." + **Salin isi sebagai teks** · **Muat ulang** |
| mode baca (proyek arsip) | "Hanya baca" |
| collab dimatikan (G50) | "Mode baca: edit bersama sedang tidak tersedia." |
| halaman penuh (`page_full`) | banner `--warning` di atas editor "Halaman mencapai batas 2 MB. Pecah isinya ke halaman lain." |
| server sibuk (4503) | "Server sedang sibuk. Mencoba lagi…" |
| akses dicabut (4403 tanpa mode baca) | dialog "Anda tidak lagi punya akses ke halaman ini." + **Kembali ke proyek** |

- "Menyimpan…" diturunkan dari state sinkron provider (`unsyncedChanges`) dan pesan `saved` terakhir. Selama ada perubahan belum tersimpan, `beforeunload` meminta konfirmasi browser (G21).
- Avatar orang yang sedang membuka halaman (awareness; dibatasi 3 + "+{n}") dan kursor berwarna dengan nama dari store anggota (`CollaborationCaret`, warna dari palet avatar).
- Toolbar format: lengket di atas editor (desktop); di HP bilah di atas keyboard (`visualViewport`), tombol 44 px: Tebal, Miring, Judul, Daftar, Daftar tugas, Kode, Tautan.
- Placeholder isi: "Mulai menulis… Ketik @ untuk menyebut anggota tim." Daftar mention kosong: "Tidak ada anggota bernama "{q}"."
- Menu ⋯ halaman: **Riwayat** · **Salin tautan** · **Hapus halaman**.
- **Riwayat:** sheet samping (desktop) / sheet penuh (HP): daftar "Sel 15 Des, 14.00 · Budi, Sari"; klik → pratinjau baca (skema ketat) + **Salin isi sebagai teks**. Catatan: "Riwayat menyimpan isi sebelum perubahan, paling sering sekali per jam dan setiap kali isi berkurang banyak, selama 30 hari. Untuk mengembalikan isi, salin bagian yang dibutuhkan."
- **Hapus:** dialog "Hapus halaman "{judul}"?" — "Halaman ini dipindah ke Sampah dan bisa dipulihkan selama 30 hari." (bila ada sub-halaman: "Halaman ini dan {n} sub-halamannya dipindah ke Sampah dan bisa dipulihkan selama 30 hari.") — **Batal** / **Hapus**. Setelahnya snackbar ""{judul}" dipindah ke Sampah." + **Urungkan** (memanggil `restore`).
- **Sampah** (`/p/[key]/pages/trash`): baris judul, "Dihapus 3 Des oleh Budi", **Pulihkan** (44 px di HP). Memulihkan sub-halaman yang induknya masih terhapus: snackbar ""{judul}" dipulihkan ke tingkat atas karena induknya masih di Sampah."
- **Halaman dihapus saat sedang diedit** (G91; dari `page.deleted` atau close 4410): `alertdialog` yang tidak tertutup lewat overlay, judul "Halaman ini dipindah ke Sampah", isi "{Budi} menghapus halaman ini. Ketikan Anda dari beberapa detik terakhir mungkin belum tersimpan." Tombol: **Salin isi sebagai teks** (dari dokumen Yjs lokal; pengumuman "Isi disalin.") · **Buka Sampah** · **Kembali ke daftar**. Bila aktor tidak diketahui (4404): judul "Halaman ini sudah dihapus."

**Tata letak per lebar:**
- **1440:** daftar halaman sebagai sidebar kiri 280 px di dalam tab Halaman (pohon), editor di kanan (kolom 760 px). Tanpa halaman terbuka (`/pages` tanpa `[id]`) dan daftar berisi: kolom kanan berisi `EmptyState` putus-putus "Pilih halaman di kiri, atau buat yang baru." + **Halaman baru**. Daftar kosong, memuat, atau gagal: tanpa split, keadaannya memakai lebar penuh. Membuka `/pages` tidak otomatis membuka halaman pertama (pola Intake Fase 2).
- **1024:** daftar sebagai drawer yang dibuka tombol "Daftar halaman"; editor penuh.
- **390:** daftar dan editor dua layar terpisah; toolbar format di atas keyboard.

**Copy keadaan:**

| Layar | Memuat | Kosong | Gagal |
|---|---|---|---|
| Daftar | skeleton 6 baris | "Belum ada halaman. Tulis catatan rapat, spesifikasi, atau panduan tim di sini." + **Halaman baru** | `LoadFailed` "Halaman tidak bisa dimuat." |
| Cari judul tanpa hasil | – | "Tidak ada halaman berjudul "{q}". Cari isi halaman lewat Ctrl K." | – |
| Editor (REST) | skeleton | – | `LoadFailed` "Halaman tidak bisa dibuka." |
| Riwayat | skeleton 5 baris | "Belum ada riwayat. Riwayat pertama disimpan saat halaman diedit lagi setelah satu jam." | `LoadFailed` "Riwayat tidak bisa dimuat." |
| Pratinjau revisi | skeleton 5 baris teks | – | `LoadFailed` "Revisi tidak bisa dibuka." |
| Sampah | skeleton 3 baris | "Sampah kosong." | `LoadFailed` "Sampah tidak bisa dimuat." |
| Halaman tidak ada/tersembunyi | – | "Halaman tidak ditemukan." | – |

**Anggaran:** ketikan muncul di browser lain ≤ 300 ms p95 (jaringan kantor); restart collab → tersambung lagi ≤ 5 detik dengan backoff provider (awal 500 ms, maks. 4 detik); isi baru dapat dicari ≤ 15 detik setelah berhenti mengetik; membuka halaman 50 KB → editor siap ≤ 1 detik.

### 5.7 Deploy collab

**Compose** (`compose.prod.yml`, G85):
- Service baru `collab`: `build: ./collab`, `restart: unless-stopped`, `mem_limit: 512m`, `<<: *hardening`, `read_only: true` + `tmpfs: /tmp`, `stop_grace_period: 30s`, healthcheck `node dist/healthcheck.js` (memanggil `/healthz` internal), `logging: *logging`.
- **Jaringan collab hanya internal** (tanpa egress internet):
  - `collab_edge` (`internal: true`, subnet `172.30.82.0/24`): caddy + collab, supaya Caddy menjangkau port 1234. collab **tidak** di `frontend`;
  - `collab` (`internal: true`, subnet `172.30.81.0/24`): api `ipv4_address: 172.30.81.2`, collab `172.30.81.3`;
  - collab tidak di `backend` (tidak bisa menjangkau DB).
- Subnet `backend` dipatok (`172.30.83.0/24`) supaya lantai SSRF webhook (§5.9.4) pasti mencakup semua jaringan compose.
- Env api: `INTERNAL_HTTP_ADDR=172.30.81.2:8790`, `COLLAB_INTERNAL_URL=http://172.30.81.3:1235`, `COLLAB_TOKEN_SECRET`, `COLLAB_TO_API_SECRET`, `API_TO_COLLAB_SECRET`, `WEBHOOK_ALLOW_HOSTS` (§5.9.4).
- Env collab: `INTERNAL_BIND=172.30.81.3`, `API_INTERNAL_URL=http://172.30.81.2:8790`, ketiga rahasia, `BASE_URL`.
- `config.Load` (api): bila salah satu dari `INTERNAL_HTTP_ADDR`/`COLLAB_INTERNAL_URL` diisi, keduanya dan ketiga rahasia wajib (≥ 32 byte, berbeda satu sama lain, bukan placeholder), dan `INTERNAL_HTTP_ADDR` tidak boleh wildcard. Bila semuanya kosong, Halaman mode baca (G50).
- `compose.behind-proxy.yml`: caddy ikut `collab_edge` (diwarisi dari file utama); tanpa perubahan lain.

**Caddy** (`deploy/Caddyfile`, `deploy/Caddyfile.behind-proxy`, `deploy/Caddyfile.dev`): `handle /collab* { reverse_proxy collab:1234 { flush_interval -1 } }` (dev: `127.0.0.1:8783`). Filter log yang menghapus URI dan `Authorization` tetap berlaku (token collab tidak lewat URL: Hocuspocus mengirim token di pesan pertama WebSocket). Path `/internal/*` tidak pernah dirute.

**nginx host** (`deploy/nginx-behind-proxy.conf.example`): `location /collab { proxy_pass …; proxy_read_timeout 3600s; proxy_send_timeout 3600s; }` seperti `/ws`.

**`.env.example`:** `COLLAB_TOKEN_SECRET=ganti-…`, `COLLAB_TO_API_SECRET=ganti-…`, `API_TO_COLLAB_SECRET=ganti-…` dengan perintah `openssl rand -hex 32` (tiga kali, nilai berbeda); `WEBHOOK_ALLOW_HOSTS=` kosong.

**`deploy/smoke.sh`:** upgrade `/collab` tanpa token ditutup (bukan 502); `GET /api/openapi.json` tanpa auth → 401; `GET /api/internal/collab/load` → 404 (tidak terjangkau lewat Caddy).

**Backup:** isi halaman ada di Postgres (`pg_dump`); collab tidak punya volume.

**Dev/E2E:** `make collab` (port 8783 publik, 8784 internal; api internal 8790), semuanya terikat ke `127.0.0.1` dan memakai rahasia acak yang dibuat sekali ke berkas git-ignored `.dev-secrets` (bukan nilai contoh), karena VM dev dipakai bersama. `make test-collab`; `make e2e` menyalakan collab bersama api dan web. Test E2E restart memakai helper di `web/e2e/helpers.ts` yang mematikan proses collab E2E (SIGTERM atau SIGKILL) lalu menyalakannya lagi, dan helper yang me-restart api E2E.

**README** (`deploy/README.md`, bagian "Update ke Fase 3" dan "Rollback dari Fase 3"):
- tiga rahasia baru di `.env`; `up -d --build` membangun collab; jaringan baru dibuat compose;
- restart collab aman (`$DC restart collab`): edit tidak hilang selama tab penulis tetap terbuka;
- urutan rollback: web → `$DC stop collab` → api, dan jendela "web dulu" hanya beberapa menit (bilah "Versi baru…" tidak hilang sampai api di-rollback);
- degradasi yang diterima (§5.0.4), termasuk nonaktif-lalu-aktif di dalam jendela rollback yang tidak mencabut token;
- **Restore:** `admin after-restore` menjeda semua webhook dan mencetak token aktif; pakai `--revoke-tokens` bila restore karena insiden; bila dump bocor, putar rahasia webhook ("tanpa masa tumpang") dan ketiga rahasia collab;
- impor Jira/Linear dapat membawa nama pelapor eksternal (mis. Jira Service Management) ke paragraf penutup deskripsi.

### 5.8 Token API dan prinsipal terpusat

#### 5.8.1 Model data (0028)

**Tabel `api_tokens`:**
- `id uuid PK`, `user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE`;
- `name text NOT NULL` (1–60 karakter);
- `token_hash bytea NOT NULL UNIQUE` (SHA-256 dari string token lengkap, `token.Hash`), `token_prefix text NOT NULL` (`pm_` + 6 karakter pertama, untuk dikenali di UI);
- `pw_fingerprint bytea NOT NULL` = SHA-256 dari `users.password_hash` saat token dibuat (G72);
- `scope text NOT NULL CHECK (scope IN ('read','write'))` (tulis mencakup baca);
- `all_projects boolean NOT NULL`;
- `expires_at timestamptz NOT NULL` (maks. 365 hari, G32), `last_used_at timestamptz NULL`, `last_used_ip inet NULL`;
- `created_at`, `created_ip inet NULL`, `revoked_at timestamptz NULL`, `revoked_by uuid NULL`, `revoke_reason text NULL CHECK IN ('user','admin','password','deactivated','restore')`.
- Indeks `(user_id) WHERE revoked_at IS NULL`.

**Tabel `api_token_projects`:** `(token_id FK CASCADE, project_id FK projects CASCADE) PK`, indeks `(project_id)`. Wajib berisi ≥ 1 baris bila `all_projects = false` (dicek di Go saat dibuat). Proyek yang hilang dari daftar tidak memperluas token: token per proyek tanpa proyek tersisa tidak bisa membaca apa pun.

**Format token:** `pm_` + 43 karakter base64url (32 byte acak, `token.New`) + 6 karakter base62 checksum CRC32, sehingga pola lengkapnya `pm_[A-Za-z0-9_-]{43}[A-Za-z0-9]{6}`. Format dan checksum diperiksa sebelum query DB. Pola ini ditambahkan ke aturan pemindai rahasia repo/CI. Hanya hash yang disimpan; nilai mentah ditampilkan sekali.

**Retensi** (G67): job `token-housekeeping` menghapus baris yang dicabut atau kedaluwarsa lebih dari 30 hari (beserta `last_used_ip`/`created_ip`).

#### 5.8.2 Middleware prinsipal

Satu middleware baru `auth.Principal(tokens, baseURL)` **menggantikan** `httpx.RequireOrigin` di akar router `/api` (`server/server.go`), setelah `requester.Headers`.

1. **Header `Authorization` dengan skema `Bearer`** (tanpa peka huruf besar; skema lain seperti `Basic` dari proxy kantor diabaikan dan request diperlakukan seperti tanpa header, G80):
   - nilai harus lolos pola dan checksum §5.8.1, selain itu 401 `invalid_token` "Token tidak valid atau sudah dicabut." tanpa query DB;
   - lookup `token_hash` + `JOIN users u` dengan `u.deactivated_at IS NULL`, `t.revoked_at IS NULL`, dan `t.pw_fingerprint = sha256(u.password_hash)`; tidak ada → 401 `invalid_token`; `expires_at` ≤ sekarang → 401 `token_expired` "Token sudah kedaluwarsa. Buat token baru di Pengaturan.";
   - 401 `invalid_token` dibatasi 30 per menit per IP → 429 `rate_limited` (mencegah banjir lookup);
   - **cookie tidak pernah dibaca**: middleware menghapus header `Cookie` dari request sebelum meneruskannya, sehingga tidak ada kode hilir yang bisa jatuh ke sesi (tidak pernah campuran);
   - cek Origin **dilewati** hanya di cabang ini, dan hanya setelah token terbukti sah;
   - rate limit 600 request per menit per token **dan** 1.200 per menit per user untuk semua tokennya (G34) → 429 `rate_limited` + `Retry-After`;
   - token `read` dengan metode selain GET/HEAD → 403 `token_read_only` "Token ini hanya boleh membaca.";
   - konteks mendapat `auth.User` milik pemilik token dengan **peran efektif `member`** (G80) dan field baru `Token *auth.TokenGrant` (`json:"-"`: `{ID, Scope, AllProjects, ProjectIDs}`);
   - `last_used_at`/`last_used_ip` diperbarui asinkron (antrean ber-buffer, satu goroutine, dibuang bila penuh), paling sering sekali per menit per token;
   - log tidak pernah memuat header `Authorization`; cukup `token_id`.
2. **Tanpa token Bearer:** perilaku hari ini persis: request yang mengubah data wajib `Origin == BASE_URL` (403 `bad_origin`); sesi dibaca oleh `RequireUser` di grup rute.

**Mengikat rute ke tabel token** (G63): `auth.RequireUser` (middleware grup chi yang berjalan setelah rute cocok) membaca `chi.RouteContext(r).RoutePattern()` + metode, lalu mencocokkannya ke tabel `server/routes_token.go`:
- prinsipal sesi → seperti hari ini;
- prinsipal token + rute ada di tabel → diizinkan bila scope cukup, selain itu 403 `token_read_only`;
- prinsipal token + rute tidak ada di tabel → 403 `token_not_allowed` "Endpoint ini tidak tersedia lewat token API."

`RequireUserOrToken` tidak dibuat dan `Mount` yang ada tidak diubah; scope tertulis di satu tempat.

**Mode rute lain:**
- `auth.NoToken` untuk semua rute publik (login, logout, undangan, reset password, halaman pemohon `/api/r/*`, `/api/healthz`): prinsipal token → 403 `token_not_allowed`, sehingga rute tanpa sesi tidak pernah berjalan tanpa cek Origin.
- `auth.RequireAdmin` dan `mutation.RequireAdminProject`: `user.Token != nil` → 403 `token_not_allowed` (lapisan kedua; peran efektif token sudah `member`).
- `/ws` dan `/collab`: hanya cookie/token collab. Header `Authorization: Bearer` pada upgrade `/ws` → 401.

**Test rute** (`server/routes_token_test.go`):
- `chi.Walk` atas router lengkap; untuk setiap rute **di luar** tabel token, request dengan token tulis yang sah (pemilik admin, anggota semua proyek) mendapat 403 `token_not_allowed` atau 401 (bukan 2xx/404); untuk setiap rute di tabel, scope yang kurang mendapat 403 `token_read_only`;
- setiap entri tabel cocok dengan rute yang benar-benar terdaftar di `chi.Walk` (mencegah salah ketik pola);
- `Authorization: Bearer` sah **dan** cookie sesi admin pada rute hanya-sesi → 403 (cookie diabaikan); request ber-cookie tanpa Origin → 403 `bad_origin`; `Bearer` rusak + cookie sah → 401 (tidak jatuh ke cookie); `Authorization: Basic …` + cookie sah + Origin → dilayani sebagai sesi.

#### 5.8.3 Permukaan API untuk token (G30, G31, G61)

Tabel `server/routes_token.go` (metode, pola chi, scope) adalah satu-satunya daftar. OpenAPI (§5.11) harus sama persis dengannya.

| Scope | Endpoint |
|---|---|
| read | `GET /api/projects`, `GET /api/projects/{id}/snapshot`, `GET /api/projects/{id}/members`, `GET /api/items/{id}`, `GET /api/items/lookup`, `GET /api/search`, `GET /api/items/{id}/attachments`, `GET /api/attachments/{id}`, `GET /api/cycles/{id}/burndown`, `GET /api/projects/{id}/progress`, `GET /api/projects/{id}/archived`, `GET /api/projects/{id}/pages`, `GET /api/pages/{id}`, `GET /api/projects/{id}/analytics`, `GET /api/analytics/overview`, `GET /api/openapi.json` |
| write | `POST /api/projects/{id}/items` (termasuk `"intake": true`), `PATCH /api/items/{id}`, `POST /api/items/{id}/move`, `POST /api/items/{id}/comments`, `POST /api/items/{id}/relations`, `DELETE /api/relations/{id}` |

Tidak tersedia lewat token: semua `DELETE` item/komentar/halaman/lampiran, arsip, intake accept/decline, unggah lampiran, view, notifikasi, `/me`, pengaturan, status, label, siklus/modul (tulis), impor, token, webhook, halaman (tulis), collab-token, semua endpoint admin.

**Tidak pernah ada email ke pemohon dari token** (G61, gabungan builder check #2 dan Security M2, opsi yang lebih ketat):
- create/PATCH item yang memuat field `requester_name` atau `requester_email` (nilai apa pun) → 403 `token_not_allowed` "Data pemohon hanya bisa diubah lewat aplikasi.";
- `move` yang **rencana** `workflow`-nya akan mengantrekan email pemohon (masuk `awaiting_confirmation`, Done yang dialihkan ke Menunggu Konfirmasi, atau `cancelled` pada task berpemohon) → 403 `token_not_allowed` "Perubahan status ini mengirim email ke pemohon. Lakukan lewat aplikasi." Keputusan diambil dari rencana `workflow` (fungsi baru `workflow.PlanMove` yang juga dipakai `Move`) di bawah kunci, sebelum menulis apa pun, bukan dari nama status. Move pada task tanpa pemohon dan "tutup tanpa konfirmasi" (tidak mengirim email) tetap boleh;
- komentar dengan `to_requester: true` → 403 `token_not_allowed`.

#### 5.8.4 Visibilitas dan batas proyek token (G1, G75)

- **Prinsipal di semua cek.** `projects.CanView(ctx, q, userID, projectID)` diganti `projects.CanView(ctx, q, principal auth.User, projectID)`. Panggilan sqlc langsung `q.CanViewProject` (`attachments/service.go`, `views/service.go`, `realtime/handler.go`) dialihkan lewat `projects.CanView`. **Test pemindai** (`server/visibility_scan_test.go`): di paket yang punya rute di `routes_token.go`, `CanViewProject`, `pm_visible_project_ids`, dan `pm_can_view_project` tidak boleh dipanggil di luar `projects/access.go` dan query yang memakai `pm_principal_project_ids`.
- **Urutan cek** (syarat Security atas G1): (1) `token_read_only`/`token_not_allowed` di middleware, seragam; (2) visibilitas pemilik → 404 bila tersembunyi; (3) batas proyek token → 403 `token_project_forbidden` "Token ini tidak berlaku untuk proyek ini." (pemilik memang bisa melihat proyek itu, jadi tidak ada yang bocor); (4) peran/scope di handler. 404 untuk "tersembunyi" dan "tidak ada" identik byte demi byte (kode, pesan, header; tanpa `X-Page-Project`/`ETag` yang berbeda). `RequireAdminProject` tetap memeriksa visibilitas sebelum peran.
- **Satu proyek** (`projects.Require`, `projects.CanView`, `mutation.lockVisible` sehingga juga `RequireWrite`/`RequireItemWrite`): menerapkan urutan (2)–(3).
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

  Dipakai (sesi mengirim `NULL`) di: `ListViewableProjects`, `search.sql` (item dan halaman), lookup, analytics overview. Daftar notifikasi tetap `pm_visible_project_ids` (rute hanya-sesi). Test EXPLAIN untuk dua kasus (sesi: tanpa `api_tokens` di rencana; token: dengan `api_tokens`) ditambah satu putaran `SET plan_cache_mode = force_generic_plan` supaya rencana generik pgx juga di-inline; test kesetaraan dengan `pm_visible_project_ids` untuk token NULL.
- Pemilik kehilangan akses ke proyek → token ikut kehilangan akses (visibilitas dihitung per request, tanpa cache).
- **Aktor:** perubahan lewat token memakai `items.Actor{UserID: pemilik, Label: "{nama} (API)"}` (G36) dan event ber-`actor_via='api'` (G62). Notifikasi ke pemilik sendiri tetap tidak dibuat (aturan aksi sendiri). Throttle email pemohon per aktor tetap berlaku untuk jalur sesi; jalur token memang tidak bisa mengirimnya (G61).
- **Pencabutan otomatis** (G33, G72): `auth.Sessions.RevokeAllForUser(ctx, tx, userID, reason)` (parameter alasan baru; satu-satunya titik yang dipakai nonaktifkan user, reset password lewat email, dan `admin reset-password`) juga mengisi `revoked_at`/`revoke_reason` semua token user itu dan menghapus `collab_grants`-nya. Mengaktifkan kembali user (`admin reactivate`) juga mencabut token yang masih tersisa (`reason='deactivated'`). `pw_fingerprint` menutup kasus reset password oleh image Fase 2 selama jendela rollback.

#### 5.8.5 Kelola token

| Endpoint | Request | Respons | Izin |
|---|---|---|---|
| `GET /api/me/tokens` | – | `{tokens:[TokenDTO]}` (aktif + tidak aktif ≤ 30 hari), `{active_count, max: 20}` | sesi |
| `POST /api/me/tokens` | `{name, scope, project_ids: [uuid]\|null, expires_in_days: 30\|90\|365, current_password}` | 201 `{token: TokenDTO, secret: "pm_…"}` | sesi |
| `DELETE /api/me/tokens/{id}` | – | 204 | sesi, pemilik |
| `GET /api/admin/tokens` | – | `{tokens:[TokenDTO & {user:{id,name,email}, last_used_ip}]}` | sesi, admin |
| `DELETE /api/admin/tokens/{id}` | – | 204 | sesi, admin |

`TokenDTO`: `{id, name, prefix, scope, all_projects, projects:[{id,key,name}], created_at, expires_at, last_used_at, revoked_at, revoke_reason, active}`. Respons yang memuat `secret` diberi `Cache-Control: no-store`.

**Validasi dan keamanan** (G32):
- `current_password` wajib dan diverifikasi argon2id dengan limiter yang sama dengan login (per user) → 403 `wrong_password` "Password salah." / 429;
- nama 1–60 → 422 `invalid_token_name` "Nama token 1–60 karakter."; `project_ids` harus proyek yang bisa dilihat pembuat → 422 `invalid_projects` "Pilih proyek yang bisa Anda lihat."; `expires_in_days` di luar 30/90/365 → 422 `invalid_expiry`; maks. 20 token aktif per user (di bawah kunci `0x706d_0015`) → 409 `too_many_tokens` "Maksimal 20 token aktif per akun. Cabut token yang tidak dipakai.";
- setelah dibuat, email pemberitahuan ke pemilik (selalu dikirim, di luar preferensi email): "Token API baru dibuat untuk akun Anda: {nama}, {Baca saja|Baca dan tulis}, {proyek}, dari IP {ip} pada {waktu}. Bila bukan Anda, cabut token di Pengaturan dan reset password."

**UI** (`web/src/app/(app)/settings/page.tsx`, komponen `web/src/components/settings/ApiTokens.tsx`):
- Judul "Token API". Teks: "Token memungkinkan skrip dan integrasi memakai pm-app atas nama Anda, dengan hak akses Anda. Simpan token seperti password." + tautan "Dokumentasi API" + penghitung "{3} dari 20 token aktif".
- Tabel token aktif: Nama (di bawahnya `pm_AbC123…` `font-mono text-xs text-muted`) · Akses ("Baca saja" / "Baca dan tulis") · Proyek ("Semua proyek" / "BIL, OPS" / "Tidak ada proyek (sudah dihapus)") · Terakhir dipakai ("Belum pernah" / "2 jam lalu") · Kedaluwarsa ("12 Mar 2027") · **Cabut**.
- Grup **"Tidak aktif (30 hari terakhir)"** di bawahnya, tanpa tombol Cabut, dengan keterangan per alasan: `user` "Dicabut {3 Des}" · `admin` "Dicabut admin {3 Des}" · `password` "Dicabut otomatis karena password direset" · `deactivated` "Dicabut karena akun dinonaktifkan" · `restore` "Dicabut setelah pemulihan database" · kedaluwarsa "Kedaluwarsa {12 Mar 2027}".
- Kosong: "Belum ada token." + **Buat token**; bila hanya ada token tidak aktif: "Belum ada token aktif." + **Buat token**. Memuat: skeleton 3 baris; gagal: `LoadFailed` "Token tidak bisa dimuat." Pada 20 token aktif, **Buat token** nonaktif dengan teks bantu "Cabut token yang tidak dipakai untuk membuat yang baru."
- Catatan: "Mereset password mencabut semua token Anda."
- **Dialog Buat token:** Nama (placeholder "mis. Laporan mingguan"), Akses (radio **Baca saja** bawaan / **Baca dan tulis**), Proyek (**Semua proyek yang bisa saya lihat** / **Pilih proyek…** multi-select; tanpa pilihan → galat inline "Pilih minimal satu proyek."), Kedaluwarsa (30 hari · **90 hari** bawaan · 1 tahun), Password Anda (wajib, "Untuk keamanan, masukkan password Anda."). Tombol **Buat token**.
- **Setelah dibuat** (G88): dialog yang sama berganti isi: "Salin token ini sekarang. Token tidak akan ditampilkan lagi." + kotak `font-mono break-all select-all` + **Salin** (44 px di HP; pengumuman "Token disalin.") + contoh `curl -H "Authorization: Bearer pm_…" {window.location.origin}/api/projects` (placeholder, bukan token nyata) + **Selesai**. Selama rahasia tampil, klik overlay tidak menutup dialog; Esc, ×, atau **Selesai** sebelum **Salin** pernah ditekan membuka konfirmasi "Tutup tanpa menyalin?" — "Token ini tidak bisa ditampilkan lagi. Anda harus mencabutnya dan membuat token baru." — **Kembali** / **Tutup**.
- **Cabut:** "Cabut token "{nama}"?" — "Skrip yang memakainya langsung berhenti bekerja." — **Batal** / **Cabut token**.
- **Admin › Token API** (`web/src/app/(app)/admin/tokens/page.tsx`): admin mendapat baris tab `nav aria-label="Bagian admin"` **Anggota** · **Token API** (gaya `ProjectTabs`); tautan sidebar "Admin" aktif untuk semua `/admin/*`. Tabel semua token aktif dengan kolom Pemilik dan IP terakhir, aksi **Cabut** dengan dialog "Cabut token "{nama}" milik {pemilik}?" — "Skrip yang memakainya langsung berhenti bekerja." — **Batal** / **Cabut token**. Memuat: skeleton 3 baris; kosong: "Belum ada token API di organisasi ini."; gagal: `LoadFailed` "Token tidak bisa dimuat."
- **Lebar:** 1440 tabel penuh; 1024 kolom Proyek dan Kedaluwarsa pindah ke baris kedua sel Nama; 390 setiap token menjadi kartu (nama + prefiks, akses, proyek, terakhir dipakai, tombol Cabut 44 px) dan dialog menjadi sheet.

### 5.9 Webhook

#### 5.9.1 Konsep

- Webhook milik **satu proyek**, dibuat dan dikelola admin yang bisa melihat proyek itu (`mutation.RequireAdminProject`, sesi saja, G37). Pemilik = pembuat. Admin yang mengubah URL menjadi pemilik baru dan harus lolos cek akses saat itu (G79), sehingga data selalu mengalir ke tujuan pilihan orang yang aksesnya diperiksa. Maks. 10 webhook per proyek → 409 `too_many_webhooks` "Maksimal 10 webhook per proyek."
- Sumbernya `project_events` proyek itu, dibaca dengan **kursor tahan lama** `webhooks.last_seq`. Webhook baru mulai dari `projects.event_seq` saat dibuat (tanpa riwayat).
- **Setidaknya sekali**, berurutan per webhook, satu event per POST (G38). Pengiriman ganda tetap mungkin (failover pemimpin, container mati di antara 2xx dan kursor maju); penerima **wajib** dedup dengan `X-PM-Delivery` (G92).

#### 5.9.2 Model data (0029)

**Tabel `webhooks`:**
- `id`, `project_id` (FK CASCADE), `owner_user_id` (FK users), `url text` (≤ 2048), `description text NULL` (≤ 200);
- `secret text NOT NULL` (`whsec_` + 43 karakter base64url dari 32 byte acak), `prev_secret text NULL`, `prev_secret_until timestamptz NULL` (G42);
- `event_types text[] NULL` (NULL = semua tipe v1);
- `state text NOT NULL CHECK IN ('active','paused','failing','owner_lost')`, `paused_reason text NULL CHECK IN ('admin','gone','restore')`;
- `last_seq bigint NOT NULL`;
- `attempt int NOT NULL DEFAULT 0`, `next_attempt_at timestamptz NULL`, `failing_since timestamptz NULL`, `last_status int NULL`, `last_error text NULL` (≤ 500, tanpa isi respons), `last_delivered_at timestamptz NULL`, `last_round_at timestamptz NULL`, `avg_duration_ms int NULL` (rata-rata 20 pengiriman terakhir);
- `gap_from_seq bigint NULL`, `gap_to_seq bigint NULL`, `gap_reason text NULL CHECK IN ('pruned','restore','skipped')`, `gap_at timestamptz NULL`, `gap_notified boolean NOT NULL DEFAULT true`;
- `version`, `created_at`, `updated_at`.
- Indeks `(project_id)`, `(state, next_attempt_at)`.

**Tabel `webhook_deliveries`:** `id`, `webhook_id` (FK CASCADE), `delivery_id text`, `seq bigint NULL` (NULL untuk ping), `event_type`, `attempt`, `status int NULL`, `error_kind text NULL` (`timeout`, `connect`, `blocked_address`, `redirect`, `http`), `error text NULL`, `duration_ms int`, `at`. Indeks `(webhook_id, at DESC)`. 100 terakhir per webhook (job housekeeping).

**`project_events.actor_kind` dan `actor_via`** juga ditambahkan di 0029 (§5.0.2, G62), karena hanya webhook yang membutuhkannya.

#### 5.9.3 Worker

Paket baru `api/internal/webhooks`: `service.go` (CRUD), `worker.go`, `egress.go` (klien HTTP berpenjaga), `public.go` (pemetaan payload), `sign.go`.

- **Pemimpin:** worker berjalan hanya di container yang memegang kunci advisory sesi `0x706d_0007` di **koneksi pool khusus** (`*pgxpool.Conn`) yang dipegang lama. Di awal setiap putaran pemimpin menjalankan `SELECT 1` di koneksi itu; gagal → berhenti mengirim, menutup koneksi, ikut pemilihan ulang. Pembaruan kursor `UPDATE webhooks SET last_seq = $seq … WHERE id = $id AND last_seq = $prev` yang mengenai 0 baris juga berarti berhenti sebagai pemimpin. Yang bukan pemimpin mencoba mengambil kunci tiap 5 detik. Dalam keadaan normal dua container tidak mengirim bersamaan; saat failover pengiriman ganda mungkin terjadi (§5.9.1).
- **Bangun:** `webhooks.Notifier` ikut di `events.MultiPublisher` (dengan `recover` per anggota, §5.6.4). `PublishProject` membangunkan worker bila proyek punya webhook aktif. Peta "proyek punya webhook aktif" di memori disegarkan lewat `db.OnCommit` setelah CRUD webhook (bukan sebelum commit) dan setiap 60 detik. Ditambah polling 5 detik sebagai jaring pengaman.
- **Penjadwalan adil** (G71): maks. 4 webhook dikirim bersamaan; satu slot dicadangkan untuk webhook ber-`avg_duration_ms` < 1 detik. Satu putaran per webhook dibatasi **20 event atau 15 detik**, lalu webhook kembali ke antrean round-robin menurut `last_round_at`. Satu webhook selalu berurutan.
- **Putaran per webhook:**
  1. `state = 'active'` dan `next_attempt_at` lewat atau NULL;
  2. cek pemilik: aktif **dan** `projects.CanView(pemilik, proyek)` (fungsi `pm_can_view_project(p_project_id, p_user_id)`); gagal → `state = 'owner_lost'`, tanpa pengiriman (G59);
  3. cek gap: `last_seq < MinRetainedEventSeq − 1` → catat gap (§5.9.6) dan majukan kursor; kirim `webhook.gap` dulu bila `gap_notified = false`;
  4. baca ≤ 20 event `seq > last_seq` (`events.LoadSince`);
  5. untuk tiap event, `public.go` memutuskan **kirim** atau **lewati** (§5.9.7); event yang dilewati memajukan kursor tanpa POST (satu `UPDATE` untuk deretan yang dilewati);
  6. kirim, catat `webhook_deliveries`; 2xx → majukan kursor (tanpa transaksi terbuka selama HTTP);
  7. gagal → jadwal retry (§5.9.5) dan berhenti untuk webhook ini.
- **Shutdown:** worker berhenti di antara POST (§5.0.5).
- **Klien** (`egress.go`): `Transport.Proxy = nil` (eksplisit, supaya `HTTPS_PROXY` dari lingkungan tidak membuat penjaga memeriksa IP proxy), timeout koneksi 5 detik, total 10 detik, badan respons dibaca maks. 64 KiB lalu dibuang, tanpa redirect (`CheckRedirect` → `http.ErrUseLastResponse`; 3xx = gagal `redirect`), TLS diverifikasi, `User-Agent: pm-app-webhook/1`.

#### 5.9.4 Penjaga SSRF (G41, revised)

Pemeriksaan di **dial** adalah keputusan yang mengikat; validasi saat simpan hanya memberi pesan cepat.

- **URL:** skema `https`; `http` hanya untuk entri `WEBHOOK_ALLOW_HOSTS`. Tanpa userinfo, tanpa fragmen, host tidak kosong. Port 443 atau 8443; port lain hanya untuk entri allowlist yang menyebut port.
- **Pemeriksaan saat dial:** `net.Dialer.Control` memeriksa **alamat IP dan port yang benar-benar dihubungi** (setelah resolusi DNS, setiap percobaan alamat), sehingga DNS rebinding antara validasi dan koneksi tidak bisa lolos. Resolver bawaan, tanpa cache DNS sendiri.
- **Daftar izin positif** (bukan daftar tolak):
  - IPv4 harus `IsGlobalUnicast()` dan tidak ada di registri special-purpose IANA (antara lain `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4`);
  - IPv6 harus di `2000::/3` dan tidak ada di registri special-purpose (antara lain `2001::/32` Teredo, `2001:10::/28`, `2001:20::/28`, `2001:db8::/32`); alamat yang menanam IPv4 (`::ffff:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `2002::/16`, Teredo) diperiksa sebagai IPv4-nya; `::/96` (IPv4-compatible) ditolak;
  - daftar special-purpose disimpan sebagai tabel di `egress.go` dengan sumber dan tanggalnya, dan diuji per entri.
- **`WEBHOOK_ALLOW_HOSTS`** (env operator, kosong secara bawaan): daftar `host[:port]` atau CIDR yang boleh walaupun privat, untuk penerima di jaringan kantor. Hanya operator server yang bisa mengubahnya. Keputusan "host ini di-allowlist" dibawa **per request** (dialer per pengiriman dengan konteks berisi entri yang cocok), tidak pernah global.
- **Lantai yang tidak bisa di-allowlist:** loopback, link-local/metadata (`169.254/16`, `fe80::/10`), subnet compose (`172.30.80.0/24`, `172.30.81.0/24`, `172.30.82.0/24`, `172.30.83.0/24`), dan alamat listener internal (`172.30.81.2:8790`, `172.30.81.3:1235`), walaupun operator menulis CIDR lebar seperti `172.16.0.0/12`. Pengecualian loopback hanya lewat `WEBHOOK_TEST_LOOPBACK=1`, yang ditolak `config.Load` bila `BASE_URL` bukan `http://localhost…`/`http://127.0.0.1…` (dev/E2E saja).
- **Kesalahan seragam:** URL yang tidak bisa di-resolve dan URL yang mengarah ke alamat terlarang mendapat jawaban yang sama, supaya validasi tidak menjadi oracle nama Docker (`db`, `collab`, `web`): 422 `webhook_url_rejected` "URL webhook tidak bisa dipakai. Gunakan alamat https:// publik yang bisa dijangkau, atau minta admin server mengizinkannya lewat WEBHOOK_ALLOW_HOSTS." Format URL yang salah: 422 `invalid_webhook_url` "URL harus diawali https://." Kegagalan dial karena penjaga dicatat di pengiriman sebagai `blocked_address` ("Alamat tujuan diblokir.", tanpa IP).
- **Batas laju:** `ping` dan perubahan URL maks. 10 per menit per webhook → 429 `rate_limited`.

#### 5.9.5 Tanda tangan, identitas, retry, keadaan

- **Header:** `Content-Type: application/json`, `X-PM-Event: item.updated`, `X-PM-Delivery`, `X-PM-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. `t` dibuat ulang **setiap percobaan**. Selama rotasi, header memuat dua `v1=` (rahasia baru lalu lama) sampai `prev_secret_until`.
- **Identitas pengiriman** (G92), stabil di semua retry:
  - event: `<webhook_id>.<seq>.<8 hex pertama sha256(project_id ‖ seq ‖ event.created_at)>`, sehingga berbeda bila seq dipakai ulang setelah restore yang tidak lengkap;
  - gap: `<webhook_id>.gap.<gap_to_seq>`; ping: `<webhook_id>.ping.<uuid>`.
- **Contoh verifikasi** di dokumentasi (Go, Node, Python): perbandingan waktu-konstan (`hmac.Equal`, `timingSafeEqual`, `hmac.compare_digest`), menerima salah satu dari beberapa `v1=`, menolak `t` di luar ±5 menit, dan dedup `X-PM-Delivery`.
- **Retry** (G39): setiap non-2xx (kecuali 410), timeout, dan kegagalan jaringan dicoba lagi setelah 10 dtk, 30 dtk, 2 mnt, 10 mnt, 30 mnt, 1 jam, lalu tiap 2 jam, masing-masing dengan jitter ±20%. Setelah 24 jam gagal berturut-turut → `state = 'failing'`, pengiriman berhenti, kursor tetap (masih menahan prune sampai batasnya).
- **410 Gone** → `state = 'paused'`, `paused_reason = 'gone'` (G58).
- **Keadaan dan transisi:** `active` ⇄ `paused` (admin); `active` → `failing` (24 jam); `active` → `owner_lost` (pemilik); semua → `active` lewat **Lanjutkan** (`attempt = 0`), dengan pilihan "dari kursor" atau "dari sekarang" (kursor ke `event_seq` saat ini, gap `reason='skipped'`). Pemilik yang pulih aksesnya tidak otomatis mengaktifkan kembali. Keadaan turunan untuk UI: `active` dengan `attempt > 0` = **Mencoba ulang**.

#### 5.9.6 Prune, gap, dan restore

- **Prune menghormati kursor** (`events.Prune`, `queries/events.sql`): untuk tiap proyek, batas hapus = `max(min(batas_waktu_30_hari, min(last_seq) webhook ber-state active/failing/owner_lost), batas_keras)`, dengan `batas_keras` = seq terbesar yang lebih tua dari 37 hari **atau** `event_seq − 200.000`, mana yang lebih besar (G40). Webhook `paused` tidak menahan prune.
- **Gap:** worker atau housekeeping menemukan `last_seq < MinRetainedEventSeq − 1` → `gap_from_seq = last_seq + 1`, `gap_to_seq = MinRetainedEventSeq − 1`, `gap_reason = 'pruned'`, `gap_at = now()`, `gap_notified = false`, kursor dipindah ke `gap_to_seq`. Sebelum event berikutnya, worker mengirim event sintetis `webhook.gap` `{from_seq, to_seq, reason}` (dengan aturan retry yang sama) lalu `gap_notified = true`. Penerima dianjurkan menyinkronkan ulang lewat API (token). Hal yang sama terjadi saat maju lagi setelah rollback ke image Fase 2.
- **`api admin after-restore`** (`cmd/api/main.go`, G45 revised):
  - setelah `BumpSeqAfterRestore`, setiap webhook mendapat `last_seq = projects.event_seq` (yang sudah dinaikkan 1.000.000), gap `reason='restore'` (kursor lama + 1 … seq baru), `gap_notified = false`, `attempt = 0`, dan **`state = 'paused'`, `paused_reason = 'restore'`**. Restore bisa menghidupkan lagi webhook yang dihapus admin setelah backup (mis. karena URL-nya bocor), jadi admin memeriksa URL dulu lalu menekan Lanjutkan;
  - perintah itu mencetak daftar token API aktif (prefiks, pemilik, scope, dibuat) karena token yang dicabut setelah backup hidup lagi; `--revoke-tokens` mencabut semuanya (`reason='restore'`). README menyarankan `--revoke-tokens` bila restore dilakukan karena insiden.

#### 5.9.7 Payload publik v1 (G43, G44, revised)

**Amplop:**

```json
{
  "schema": "pm.webhook.v1",
  "id": "<X-PM-Delivery>",
  "type": "item.updated",
  "seq": 1234,
  "occurred_at": "2026-12-12T03:04:05Z",
  "project": {"id": "…", "key": "BIL", "name": "Billing"},
  "actor": {"type": "member", "id": "…", "name": "Budi"},
  "data": {}
}
```

`actor` diturunkan dari `project_events.actor_kind/actor_via` (G62): `member` (dengan `id`, `name`; aksi token: `"via": "api"`), `requester` (tanpa nama dan email), `system`. Baris tanpa `actor_kind`: `actor_user_id` ada → `member`, selain itu `system`.

**Waktu isi:** bentuk dan nilai `data` diambil dari payload event (keadaan saat event terjadi). Hanya **nama** status, label, user, dan proyek yang dicari saat kirim; yang sudah terhapus menjadi `null`. Retry dua jam kemudian tidak pernah mengirim keadaan masa depan di event lama.

**Aturan lewati** (diputuskan `public.go` saat kirim; kursor maju tanpa POST):
- tipe yang tidak ada di tabel di bawah, atau tidak dipilih di `event_types`;
- `comment.*`, `attachment.*`, dan `relation.*` (salah satu ujung) yang menyangkut item yang **saat ini** di Intake (pending/snoozed/declined) atau terhapus ketika masih di Intake;
- komentar `kind='system'` (termasuk impor dan `requester_email_skipped`).

**Tipe yang diteruskan**, dibangun dari struct dengan daftar kunci eksplisit (bukan payload event mentah):

| Tipe | `data` |
|---|---|
| `item.created`, `item.updated` | `item`: `{id, key, number, type, title, status:{id,name,category}, priority, assignees:[{id,name}], labels:[{id,name}], start_date, due_date, estimate_points, parent_id, cycle_id, module_ids, has_requester, created_at, updated_at, version, url}` |
| `item.deleted` | `{id, key, reason: "deleted"\|"archived"}` |
| `comment.created`, `comment.updated` (anggota, internal) | `comment`: `{id, item_id, item_key, author:{type:"member",id,name}, body_text (≤ 16 KiB, `body_truncated`), created_at, edited_at}` |
| `comment.created`, `comment.updated` (pemohon, atau `to_requester: true`) | `comment`: `{id, item_id, item_key, author:{type:"requester"}\|{type:"member",id,name}, body_text: null, body_omitted: "requester"\|"to_requester", created_at, edited_at}` |
| `comment.deleted` | `{id, item_id}` |
| `relation.created` / `relation.deleted` | `{id, kind, from_item_id, to_item_id}` / `{id}` |
| `attachment.created` / `attachment.deleted` | `{id, item_id, file_name, content_type, size_bytes, url}` / `{id, item_id}` (`url` butuh token baca). Pemohon tidak bisa mengunggah lampiran (desain 2 §5.6), jadi nama berkas selalu dari anggota |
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

**Tidak pernah diteruskan:** `activity.created`, `intake.*`, `view.*`, `project.members_changed`, isi halaman, deskripsi task, email apa pun (anggota maupun pemohon), nama pemohon, badan komentar pemohon dan komentar ke pemohon, `client_mutation_id`. Tidak ada opsi per webhook untuk menyertakan percakapan pemohon (G94).

**Test:** set kunci JSON setiap tipe dikunci persis (pola DTO pemohon). Fuzz: proyek uji dengan email pemohon `rahasia+…@contoh.id` dan nama pemohon unik menjalankan semua jenis mutasi, **ditambah** pemohon menulis balasan berisi email dan nama itu di badan teks, anggota membalas `to_requester` dengan menyebut nama itu, serta komentar, lampiran, dan relasi ditambahkan pada item Intake. Tidak ada payload yang boleh memuat string tersebut, dan tidak ada event untuk item Intake yang terkirim.

#### 5.9.8 API kelola webhook (sesi, admin proyek)

| Endpoint | Request | Respons |
|---|---|---|
| `GET /api/projects/{id}/webhooks` | – | `{webhooks:[WebhookDTO]}` |
| `POST /api/projects/{id}/webhooks` | `{url, description?, event_types?: [..]\|null}` | 201 `{webhook, secret}` |
| `PATCH /api/webhooks/{id}` | `{url?, description?, event_types?, state?: "active"\|"paused"}` | `{webhook}`; mengubah `url` menjadikan pengubah pemilik (G79) |
| `DELETE /api/webhooks/{id}` | – | 204 |
| `POST /api/webhooks/{id}/ping` | – | 202 `{delivery_id}` (dikirim worker di luar urutan kursor; boleh di keadaan apa pun; tidak memajukan antrean) |
| `POST /api/webhooks/{id}/resume` | `{from: "cursor"\|"now", take_over?: bool}` | `{webhook}` (`take_over`: admin yang menekan menjadi pemilik) |
| `POST /api/webhooks/{id}/rotate-secret` | `{immediate?: bool}` | `{secret, previous_valid_until\|null}` (`immediate`: rahasia lama langsung tidak berlaku, untuk kebocoran) |
| `GET /api/webhooks/{id}/deliveries` | – | `{deliveries:[{id, delivery_id, seq, event_type, attempt, status, error_kind, error, duration_ms, at}]}` |

`WebhookDTO`: `{id, project_id, url, description, event_types, state, paused_reason, retrying, owner:{id,name}, last_seq, project_seq, pending, last_status, last_error, last_delivered_at, failing_since, next_attempt_at, attempt, gap:{from_seq,to_seq,reason,at}|null, created_at}`. `pending` dihitung hanya atas tipe yang akan dikirim (bukan selisih seq mentah). Rahasia hanya muncul di respons buat dan putar ulang, dengan `Cache-Control: no-store`. `event_types` hanya boleh tipe di tabel §5.9.7 → 422 `invalid_event_types`. Webhook proyek tersembunyi → 404 `webhook_not_found`; non-admin → 403 `forbidden`.

**UI** (Pengaturan proyek › bagian **Webhook**, hanya admin; `web/src/components/settings/WebhookSettings.tsx`):
- Teks: "Kirim event proyek ini ke layanan lain, misalnya bot chat tim, setiap ada perubahan. Payload tidak pernah memuat email atau percakapan dengan pemohon." + tautan "Format payload" (ke dokumentasi API).
- Daftar: URL (terpotong), chip keadaan **Aktif** · **Mencoba ulang** (`--warning`) · **Dijeda** · **Gagal, dihentikan** · **Pemilik kehilangan akses**, "Terakhir terkirim 2 menit lalu" / "Belum pernah terkirim", "Antrean 3 event". Mencoba ulang menambah teks "Percobaan ke-{attempt} gagal ({last_error}). Dicoba lagi {14.32}." di daftar dan detail. Dijeda karena 410: "Penerima menjawab 410 (sudah tidak ada)."; karena restore: "Dijeda setelah pemulihan database. Periksa URL, lalu Lanjutkan."
- Kosong: `EmptyState` "Belum ada webhook." + **Tambah webhook**. Memuat: skeleton; gagal: `LoadFailed` "Webhook tidak bisa dimuat."
- **Dialog tambah/ubah:** URL ("https://…"), Keterangan (opsional), Event (**Semua event** / **Pilih event…** daftar centang per grup **Task · Komentar · Relasi · Lampiran · Status & Label · Siklus & Modul · Halaman · Proyek**). Tombol **Simpan**. Mengubah URL webhook milik admin lain menampilkan catatan "Anda akan menjadi pemilik webhook ini."
- **Setelah dibuat:** "Rahasia penanda tangan. Salin sekarang; tidak akan ditampilkan lagi." + kotak rahasia + **Salin** + contoh verifikasi singkat, dengan penjaga reveal-once yang sama seperti token (G88).
- **Detail webhook** sebagai sheet samping di 1440 dan 1024 (halaman pengaturan tetap satu kolom), sheet layar penuh di 390. Isinya tabel "Pengiriman terakhir" (Waktu · Event, "Ping" untuk ping · Status: kode HTTP atau "Waktu habis" / "Gagal tersambung" / "Alamat tujuan diblokir." / "Redirect tidak diikuti" · Durasi · Percobaan), lalu tombol **Kirim ping** · **Jeda**/**Lanjutkan** · **Putar ulang rahasia** · **Hapus**.
  - Pengiriman: memuat skeleton 5 baris; kosong "Belum ada pengiriman. Tekan **Kirim ping** untuk mencoba."; gagal `LoadFailed` "Riwayat pengiriman tidak bisa dimuat."
  - **Kirim ping:** tombol `loading`, lalu snackbar "Ping dikirim. Hasilnya muncul di Pengiriman terakhir." Tabel diambil ulang tiap 2 detik selama 30 detik. Di webhook yang tidak aktif, teks bantu "Ping tidak memajukan antrean."
  - **Lanjutkan** (untuk Gagal/Dijeda/Pemilik kehilangan akses) membuka dialog "Lanjutkan pengiriman" berisi radio "Kirim {pending} event yang tertunda" (bawaan) dan "Lewati event yang tertunda dan mulai dari sekarang" (teks bantu "Penerima akan mendapat event webhook.gap."), tombol **Batal** / **Lanjutkan**. Banner pemilik memakai dialog yang sama dengan centang terkunci "Jadikan saya pemilik webhook".
  - **Putar ulang rahasia:** dialog "Putar ulang rahasia webhook?" — "Rahasia lama tetap berlaku 24 jam supaya Anda sempat memperbarui penerima." + centang "Rahasia bocor: hentikan rahasia lama sekarang" — **Batal** / **Putar ulang**. Rahasia baru tampil dengan penjaga reveal-once.
- **Banner gap:** "Event #{from}–#{to} tidak terkirim ({alasan}). Penerima sebaiknya menyinkronkan ulang lewat API." Alasan: "terlalu lama tertunda", "database dipulihkan dari backup", "dilewati oleh admin". Hilang setelah pengiriman sukses pertama sesudah gap, atau ditutup manual (disimpan per perangkat).
- **Banner gagal:** "Pengiriman gagal sejak {waktu}: {last_error}. Event yang tertunda disimpan paling lama 37 hari sejak terjadi; setelah itu dilewati." + **Lanjutkan…**.
- **Banner pemilik:** "Pemilik webhook ({nama}) tidak lagi punya akses ke proyek ini. Pengiriman dihentikan." + **Ambil alih dan lanjutkan…**.
- Hapus: "Hapus webhook ke {host}?" — "Event berikutnya tidak akan dikirim." — **Batal** / **Hapus**.
- **Lebar:** 1440 dan 1024 daftar satu kolom di halaman pengaturan, detail sebagai sheet samping 480 px; 390 daftar kartu, detail dan dialog sebagai sheet layar penuh, tabel pengiriman menjadi daftar (waktu, event, status).

### 5.10 Impor Jira dan Linear

#### 5.10.1 Alur dan batas

Paket baru `api/internal/importer/csvx` (pembaca CSV berbatas, bersama), `importer/jira`, `importer/linear`. Pola importer Trello (`importer/trello`): **admin saja** (`auth.RequireAdmin`), satu transaksi, `projects.RequireWrite` sebagai pernyataan pertama, satu `project.resync` di akhir, aktivitas `imported` per task tanpa `activity.created` (G47).

**Transport** (G66): CSV tidak dibungkus JSON (escape JSON membuat berkas 20 MB melewati batas body).

| Endpoint | Request | Respons |
|---|---|---|
| `POST /api/projects/{id}/import/{jira\|linear}/preview` | body mentah `Content-Type: text/csv` | `{source, issues, comments, statuses:[{name,count,suggested_status_id,suggested_category}], people:[{key,name,email?,count,suggested_user_id}], labels:[{name,count,exists}], modules:[{name,count,exists}], cycles:[{name,start_date,end_date,count,importable}], duplicates, duplicates_deleted, warnings:[{row?,code,message}]}` |
| `POST /api/projects/{id}/import/{jira\|linear}` | `multipart/form-data`: bagian `csv` (berkas) + bagian `mapping` (JSON ≤ 1 MiB: `{status_map:{nama:statusId}, member_map:{key:userId\|null}, label_mode:"create"\|"skip", create_modules: bool, include_archived: bool, triage_to_intake: bool}`) | `{imported_items, imported_comments, skipped, duplicates, created_labels, created_modules, created_cycles, warnings}` |

Preview tidak menulis apa pun (transaksi baca + `projects.Require` + admin); 10 per menit per user. **Satu impor atau preview berjalan per proses** (semaphore, G83; anggaran memori dibagi dengan pratinjau gambar lampiran) → 429 `import_busy` "Impor lain sedang berjalan. Coba lagi sebentar lagi."

**Batas** (konstanta di `csvx/limits.go`, pesan mengikuti Trello):
- berkas ≤ 20 MiB, body ≤ 21 MiB → 413 `payload_too_large` "Berkas terlalu besar (maks. 20 MB).";
- ≤ 5.000 issue → 422 `import_too_large` "Berkas terlalu besar (maksimal 5000 issue).";
- ≤ 500 kolom, sel ≤ 64 KiB (lebih panjang dipotong + peringatan), **≤ 20.000 komentar total** (sama dengan anggaran yang diukur, karena transaksi memegang kunci proyek) dan ≤ 1.000 per issue (sisanya dibuang + peringatan);
- ≤ 200 status berbeda, ≤ 1.000 orang, ≤ 1.000 label;
- modul dan siklus tunduk pada batas proyek yang ada (500/500) → 422 `too_many_modules`/`too_many_cycles` bila impor akan melewatinya;
- relasi tunduk pada `relations.MaxPerItem = 100` (kelebihan dilewati + peringatan).

**Membaca CSV:** UTF-8 (BOM dibuang); bukan UTF-8 → 422 `invalid_csv` "Berkas harus CSV UTF-8."; pemisah dideteksi dari baris header (koma atau titik koma); kutip ganda RFC 4180 dengan baris baru di dalam sel; kolom bernama sama yang berulang (Jira) dikumpulkan sebagai daftar. Baris rusak → 422 `invalid_csv` "CSV tidak bisa dibaca di baris {n}." Header tanpa kolom wajib → 422 `not_jira_csv` "Berkas bukan ekspor CSV Jira (kolom Summary dan Issue key tidak ditemukan)." / `not_linear_csv` "Berkas bukan ekspor CSV Linear (kolom ID dan Title tidak ditemukan)."

**Validasi pemetaan:**
- setiap nama status di CSV wajib dipetakan ke status **proyek ini**; tujuan berkategori `awaiting_confirmation` ditolak (422 `invalid_mapping` "Status Menunggu Konfirmasi tidak bisa jadi tujuan impor.") supaya impor tidak memicu email pemohon; status yang tidak dipetakan → 422 `invalid_mapping` "Petakan semua status dulu.";
- `member_map` hanya boleh berisi anggota aktif yang bisa melihat proyek (aturan `ValidAssignees`, penting untuk proyek privat) → 422 `invalid_mapping` "Anggota yang dipilih tidak punya akses ke proyek ini."

**Impor ulang** (G51): setiap task impor menyimpan `import_source` dan `import_ref` (kunci asli, mis. `ABC-123`). Baris dengan `(project, source, ref)` yang sudah ada **termasuk task yang sudah dihapus** dilewati dan dihitung di `duplicates` (yang terhapus juga di `duplicates_deleted`, "sudah pernah diimpor (dihapus)"). Importer Trello ikut mengisi `('trello', card.id)` dan melewati duplikat dengan aturan yang sama (G65); task Trello lama tetap NULL.

**Tanggal asli dan riwayat** (G46): `items.InsertInput` mendapat `CreatedAt *time.Time` (hanya untuk importer). Riwayat status ditulis dengan `source='import'`:
- tujuan berkategori terbuka → satu baris di `created_at` asli ke status itu;
- tujuan berkategori `done`/`cancelled` → dua baris: di `created_at` asli ke status terbuka pertama proyek (`unstarted`, atau `backlog` bila tidak ada), lalu di tanggal selesai/batal asli (atau waktu impor bila tidak ada) ke status tujuan. Dengan begitu analitik "Selesai" (G11) dan "status pada T" terdefinisi.

Tanggal tanpa zona dibaca sebagai WIB.

**Teks:** deskripsi (Jira wiki markup, Markdown Linear) dan badan komentar diimpor sebagai teks biasa lewat `richtext.DocFromText` (tanpa tautan dari markup, G51), ditambah paragraf penutup deskripsi "— Diimpor dari {Jira|Linear} {KEY} · dilaporkan oleh {nama} · dibuat {tanggal}".

**Komentar impor** (G83) disimpan dengan label "{nama} (Jira)" atau "Jira" **tanpa** `author_user_id`, walaupun penulisnya dipetakan ke anggota, supaya admin tidak bisa membuat komentar yang tampil sebagai tulisan orang lain.

**Item Triage Linear** menjadi permintaan Intake `pending` tanpa data pemohon; analitik mengabaikannya (G15).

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
| `Comment` (berulang, `tanggal;accountId;teks`) | komentar impor | label "{nama} (Jira)" bila account id dikenal di `member_map`, selain itu "Jira"; tanpa `author_user_id` (G83) |
| `Outward/Inward issue link (Blocks)`, `(Relates)`, `(Duplicate)` | relasi | hanya bila kedua ujung ikut diimpor; `blocks`/`relates_to`/`duplicate_of`; siklus dua arah dilewati |
| `Created`, `Resolved` | `created_at`, waktu riwayat selesai/batal | |
| `Sprint` (berulang) | – | tidak diimpor (tanggal sprint tidak ada di CSV), peringatan sekali (G48) |
| `Attachment`, `Watchers`, `Fix Version/s`, `Environment`, kolom lain | – | dilaporkan sebagai jumlah yang diabaikan; `Environment` ditambahkan ke deskripsi |

Format tanggal yang dicoba berurutan: `02/Jan/06 3:04 PM`, `2/Jan/06 3:04 PM`, `02/Jan/06`, `2006-01-02 15:04`, `2006-01-02T15:04:05.000-0700`, `2006-01-02`, termasuk singkatan bulan bahasa Indonesia (Mei, Agu, Okt, Des). Gagal diurai → kosong + peringatan per kolom (dibatasi 50 peringatan, sisanya diringkas).

#### 5.10.3 Pemetaan Linear (Settings › Import/Export › Export CSV)

| Kolom Linear | pm-app | Catatan |
|---|---|---|
| `ID` (mis. `ENG-123`) | `import_ref` | wajib |
| `Title` | judul | |
| `Description` | deskripsi (teks biasa dari Markdown) | |
| `Status` | status | lewat `status_map`; saran nama: Backlog → `backlog`, Todo → `unstarted`, In Progress → `started`, In Review → `review`, Done → `done`, Canceled/Cancelled/Duplicate → `cancelled`; **Triage** → bila `triage_to_intake` (bawaan aktif) task dibuat sebagai permintaan Intake `pending` tanpa pemohon dan tidak butuh pemetaan (G49) |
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

#### 5.10.4 UI impor (G89)

Halaman `/p/[key]/import` (`web/src/app/(app)/p/[key]/import/page.tsx`, admin) mendapat pilihan sumber **Trello · Jira · Linear** (radiogroup kartu). Bagian Impor di Pengaturan proyek: teks "Pindahkan task dari ekspor Trello, Jira, atau Linear ke proyek ini." dan tombol **Impor…** (sebelumnya "Impor dari Trello").

Jira dan Linear memakai **stepper yang sama dengan Trello**: "1. Berkas 2. Status 3. Orang 4. Opsi 5. Tinjau", dengan **Kembali**/**Lanjut**. Istilah diseragamkan di ketiga sumber: "berkas ekspor" dan opsi anggota "Tidak dipetakan".
1. **Berkas:** petunjuk ekspor ("Jira: Filter issue → Export → Export Excel CSV (all fields)." / "Linear: Settings → Import / Export → Export CSV."), area seret "Seret berkas ekspor CSV ke sini atau **pilih berkas** · maks. 20 MB". Berkas > 20 MB ditolak di browser sebelum dikirim. Setelah dipilih: "Membaca berkas…" lalu preview.
2. **Status:** tabel nama sumber · jumlah · select status tujuan (terisi saran; status berkategori Menunggu Konfirmasi tidak ditawarkan). **Lanjut** nonaktif sampai semua dipetakan, dengan teks bantu terlihat "Petakan semua status dulu."
3. **Orang:** nama · jumlah · select anggota (hanya anggota yang punya akses ke proyek) atau "Tidak dipetakan".
4. **Opsi:** label ("Buat label baru" / "Lewati label"), centang "Buat modul dari Epic dan Komponen" (Jira) atau "dari Project" (Linear), "Sertakan issue yang diarsipkan" (Linear), "Jadikan issue Triage permintaan Intake" (Linear).
5. **Tinjau:** ringkasan "1.240 issue, 3.122 komentar, 10 sudah pernah diimpor", daftar peringatan yang bisa dilipat, catatan "Impor besar menahan perubahan di proyek ini hingga satu menit.", tombol **Impor {n} task**. Saat berjalan: "Mengimpor… Jangan tutup tab ini." Selesai: "1.230 task diimpor, 3.122 komentar. 10 dilewati karena sudah pernah diimpor." + **Buka papan**. Semua duplikat: "Semua issue di berkas ini sudah pernah diimpor. Tidak ada task baru."

**Gagal:**
- galat 4xx: pesan api inline + **Coba lagi**;
- jaringan putus, timeout, atau 5xx setelah tombol Impor ditekan (keadaan `UNCERTAIN`, sama dengan Trello): "Impor belum pasti selesai. Buka papan untuk memeriksa. Mengimpor lagi aman: task yang sudah masuk akan dilewati." + **Buka papan** · **Impor lagi**.

**Lebar:** 1440 kolom isi 960 px, tabel pemetaan dengan kolom penuh; 1024 sama dengan lebar kolom penuh; 390 setiap langkah satu layar dengan **Lanjut** lengket di bawah, tabel pemetaan sebagai kartu, select sebagai sheet.

**Anggaran:** preview 5.000 issue ≤ 5 detik; impor 5.000 issue + 20.000 komentar ≤ 60 detik dalam satu transaksi (diukur dan dilaporkan di batas maksimum, seperti 1.000 task arsip di fix wave L5).

### 5.11 OpenAPI dan dokumentasi

- **Berkas:** `api/internal/openapi/openapi.yaml` (**OpenAPI 3.0.3**, ditulis tangan, deskripsi berbahasa Indonesia, nama field Inggris; nullable memakai `nullable: true`). `go generate ./internal/openapi` menghasilkan `openapi.json` yang di-embed, sehingga binary produksi tidak membawa parser YAML. Isi: semua rute di `server/routes_token.go` dengan parameter, body, respons sukses dan error (`{"error":{"code","message"}}` dengan daftar kode per rute), skema DTO (Item, Comment, Page, Project, Snapshot, Analytics, Search), `securitySchemes.bearer` (`pm_…`), ekstensi `x-pm-scope: read|write`, dan bagian "Webhook" yang menjelaskan amplop, tipe event, aturan lewati, header, identitas pengiriman, dan contoh verifikasi tanda tangan (Go, Node, Python; §5.9.5).
- Sebelum menulis seluruh berkas, builder menjalankan spike satu skema nullable melalui `kin-openapi` loader dan `openapi3filter` untuk memastikan validasinya bekerja.
- **Disajikan:** `GET /api/openapi.json`, butuh sesi atau token baca (G52). `Cache-Control: private, max-age=300`.
- **Halaman dokumentasi:** `/docs/api` di web (`web/src/app/(app)/docs/api/page.tsx`), wajib login, dirender komponen sendiri yang ringan dari JSON itu: daftar endpoint per tag di kiri, detail di kanan (parameter, skema request/respons sebagai pohon, kode error, contoh `curl` dengan placeholder `pm_…`, bukan token nyata), bagian Webhook. Tanpa pustaka dokumentasi pihak ketiga. Tautan dari Pengaturan › Token API, Pengaturan proyek › Webhook, dan palette ("Dokumentasi API"). **Lebar:** 1440 dua panel (daftar 280 px + detail); 1024 daftar sebagai drawer; 390 daftar endpoint sebagai accordion dengan tombol header 44 px, contoh kode bisa digeser horizontal. Memuat: skeleton; gagal: `LoadFailed` "Dokumentasi API tidak bisa dimuat."
- **Versi:** `info.version` = `3.0.0`. Tanpa prefiks `/api/v1` (G53): perubahan di Fase berikutnya hanya aditif; perubahan yang memecah kompatibilitas butuh path baru.
- **Suite kontrak** (`api/internal/server/openapi_contract_test.go`, satu tempat, bukan helper di ±15 paket):
  1. spesifikasi lolos `kin-openapi` loader `Validate`; `openapi.json` sinkron dengan YAML;
  2. himpunan (metode, path, `x-pm-scope`) = tabel `routes_token.go`, dan setiap entri tabel terdaftar di `chi.Walk` (pola chi dan path OpenAPI sama-sama memakai `{id}`);
  3. `server.New` penuh dengan seed memanggil **setiap** rute di tabel memakai token: respons sukses dan setiap error yang terdokumentasi divalidasi lewat `openapi3filter` (`kin-openapi`, dependensi test saja);
  4. setiap kode error yang muncul di suite ini tercantum di spesifikasi rute itu.

## 6. Rulings

Format: Ruling: keputusan — alasan — risikonya kalau salah. Diambil Claude atas nama pemilik (mode otonom); mengikat builder dan reviewer kecuali dibatalkan pemilik.

**Lintas fitur**
- **G1.** (revised) Ruling: kriteria roadmap "non-anggota mendapat 403 di semua jalur" dibaca sebagai "ditolak tanpa data". Sumber daya yang dialamatkan dengan id di proyek yang tidak terlihat tetap menjawab **404 `*_not_found`** seperti di Fase 2 (item, halaman, webhook, view, lampiran), identik byte demi byte dengan yang tidak ada (kode, pesan, header). **403** dipakai bila prinsipal sah tetapi haknya kurang dan keberadaannya bukan rahasia baginya: token di luar proyeknya (`token_project_forbidden`), token baca yang menulis (`token_read_only`), token di rute yang bukan untuknya (`token_not_allowed`), non-admin di pengaturan webhook (`forbidden`), koneksi collab yang dicabut (close 4403), langganan WS yang dicabut (`error forbidden`, sudah ada). Urutan cek: middleware token → visibilitas pemilik → batas proyek token → peran/scope. Payload webhook tidak pernah terkirim bila pemilik kehilangan akses. Disetujui Security Architect dengan syarat test di §5.8.4 — Fase 2 sudah mengunci 404 untuk tidak membocorkan keberadaan proyek privat, dan mengubahnya menjadi 403 justru membocorkan keberadaan — pemilik yang membaca roadmap secara harfiah melihat 404 di beberapa jalur; perlu penjelasan, bukan perubahan kode.
- **G54.** Ruling: kolom `users.email_notifications` dihapus di migrasi pertama Fase 3 (0024), sesuai rencana desain 2 — kode Fase 2 sudah tidak membacanya dan trigger 0013 tidak dibutuhkan lagi — rollback ke image 1.1 dari DB Fase 3 tidak lagi mungkin (memang tidak didukung; README).
- **G60.** (revised) Ruling: Fase 3 dikerjakan sebagai tiga sub-plan berurutan 3a → 3b → 3c di branch `feat/fase-3` dengan nomor migrasi tetap dan aturan lane G64 (§9); fondasi web keamanan (CSP) dan state UI bersama pindah ke 3a, kolom aktor event ke 3c — satu rencana untuk 14 blok terlalu besar untuk direview sebagai satu kesatuan, dan urutan ini mengirim nilai paling terlihat (tampilan) lebih dulu — kalau pemilik ingin rilis per sub-plan, rilis 3a dan 3b masing-masing butuh catatan rollback sendiri (§5.0.4 sudah per fitur).

**Tabel, Kalender, Gantt**
- **G2.** Ruling: nilai URL `view=spreadsheet|calendar|gantt`, label UI "Tabel", "Kalender", "Gantt"; pengalih diberi nama aksesibel "Tata letak" karena "Tampilan" sudah dipakai untuk view tersimpan — konsisten dengan segmen URL berbahasa Inggris dan istilah yang sudah dipakai — "Tabel" mungkin kurang dikenali dari "Spreadsheet" oleh pengguna Plane; tooltip memuat keduanya.
- **G3.** Ruling: pilihan kolom Tabel disimpan per user per proyek di `localStorage`, bukan di view tersimpan — tanpa migrasi dan tanpa sinkron; kolom adalah preferensi pribadi — susunan kolom tidak bisa dibagikan lewat view; bisa ditambah kemudian sebagai `saved_views.sheet_columns` opsional.
- **G4.** Ruling: Tabel hanya edit satu sel; tanpa tempel banyak sel, isi-ke-bawah, atau edit massal — setiap edit lewat jalur `useItemPatch`/`useMoveItem` yang sudah teruji, dan edit massal status bisa memicu banyak email pemohon — tim yang terbiasa spreadsheet harus mengedit satu per satu.
- **G5.** Ruling: Kalender menempatkan task hanya di tanggal tenggat; tanggal mulai tidak dipakai — satu chip per task membuat grid bulan terbaca dan seret jelas artinya; bentang waktu ada di Gantt — task panjang tidak terlihat "berlangsung" di kalender.
- **G6.** Ruling: menyeret task ke tanggal sebelum tanggal mulainya ikut menggeser tanggal mulai dengan selisih yang sama (durasi tetap), dalam satu PATCH — menghindari 422 `invalid_dates` saat menyeret dan menjaga rencana — pengguna yang hanya ingin memajukan tenggat harus mengubah tanggal mulai lagi di panel.
- **G7.** Ruling: minggu di Kalender, ember analitik, dan header Gantt mulai Senin, tanggal WIB — kebiasaan kantor di Indonesia dan sama dengan preset `this_week` Fase 2 — tidak ada.
- **G8.** Ruling: Gantt tidak menjadwalkan otomatis; bentrok "memblokir" hanya ditandai merah — pergeseran berantai yang tak terduga lebih merugikan daripada penanda; data relasi bisa berisi siklus panjang — tim mengatur ulang jadwal secara manual.
- **G9.** (revised) Ruling: mengubah jadwal dan membuat dependensi dengan menyeret bar hanya aktif bila lebar ≥ 1024 px **dan** `(pointer: fine)`; di layar sentuh berapa pun lebarnya dan di bawah 1024 px Gantt hanya-lihat dan edit lewat panel; keyboard memakai `[`/`]` untuk tanggal mulai (bukan Alt+panah) — bar 1 hari di skala Minggu hanya 14 px dan gerak horizontal di layar sentuh juga menggulir linimasa; Alt+← adalah tombol Kembali browser — pengguna tablet tidak bisa menyeret bar.
- **G10.** Ruling: dependensi yang dibuat dari Gantt selalu `blocks`; jenis relasi lain dibuat di panel — Gantt hanya menggambar "memblokir" — tidak ada.

**Analitik**
- **G11.** (revised) Ruling: "Selesai" = baris `item_status_history` ke kategori `done` (bukan `reassign`) yang kategori baris sebelumnya untuk item itu bukan `done` **atau tidak ada** (baris pertama dihitung); pendahulu di luar rentang dibaca sebagai satu baris per item; task yang selesai dua kali dihitung dua kali; Dibatalkan seri sendiri dengan aturan yang sama — menghitung kejadian, cocok dengan "dibuat vs selesai" per minggu, tahan terhadap hapus status (F27/F30), dan menghitung task impor/task yang dibuat langsung selesai — task yang dibuat langsung di kolom Selesai lewat UI ikut terhitung selesai pada hari dibuat.
- **G12.** (revised) Ruling: velocity menghitung bobot task berkategori `done` pada akhir hari terakhir siklus (Dibatalkan tidak dihitung, berbeda dari burndown), 6 siklus terakhir yang berakhir, rata-rata 3 terakhir; metrik (poin atau jumlah task) ditentukan sekali untuk keenam siklus — velocity mengukur kapasitas kerja nyata, dan satu grafik tidak boleh mencampur satuan — dua angka "selesai" yang berbeda di halaman siklus dan analitik; catatan di bawah grafik menjelaskannya.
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
- **G21.** (revised) Ruling: collab menandai dokumen kotor dengan debounce 2 detik (maks. 10 detik) dan menyimpan lewat penyimpan single-flight (G68); tanpa penyimpanan IndexedDB di browser; selama ada perubahan belum tersimpan browser meminta konfirmasi sebelum tab ditutup, dan chip editor meningkat ke peringatan setelah 30 detik terputus — restart collab tidak menghilangkan karakter selama tab penulis tetap terbuka (state Yjs di tab disinkronkan ulang), dan IndexedDB menyimpan isi dokumen di komputer bersama — kalau collab mati keras **dan** penulis menutup tab dalam jendela ≤ 10 detik yang sama, ketikan terakhir hilang.
- **G22.** (revised) Ruling: state Yjs per halaman maks. 2 MiB, ditegakkan collab **sebelum** update diterapkan dan diperiksa lagi oleh Go saat simpan; lewat batas, halaman menjadi hanya-baca dengan pesan untuk memecah isi — melindungi memori collab (512 MiB) dan ukuran baris; batas yang hanya diperiksa saat simpan terlambat 2–10 detik — halaman sangat panjang yang sering diedit (riwayat Yjs ikut membesar) bisa mencapai batas; pemecahan manual.
- **G23.** Ruling: pencabutan akses collab didorong dari Go setelah commit, ditambah pemeriksaan ulang semua koneksi tiap 60 detik — biasanya < 2 detik, paling lama 60 detik walaupun pemberitahuan hilang — selama ≤ 60 detik pada kasus terburuk user yang dikeluarkan masih melihat ketikan.
- **G24.** (revised) Ruling: simpan isi dari collab tetap diterima walaupun proyek baru saja diarsipkan, asalkan halaman punya hibah tulis hidup (G73); simpan untuk halaman terhapus ditolak — ketikan sebelum arsip adalah pekerjaan sah, sedangkan halaman terhapus tidak boleh hidup lagi — beberapa detik isi bisa berubah setelah proyek diarsipkan.
- **G25.** (revised) Ruling: notifikasi mention halaman dikirim saat simpan untuk user yang baru disebut, ditahan 10 menit per (halaman, user), aktornya editor terakhir di jendela simpan **setelah** divalidasi punya hibah tulis; tanpa aktor yang lolos, tidak ada notifikasi — mention diketik huruf per huruf dan disimpan berkala; collab tidak boleh bisa memalsukan pengirim — bila dua orang mengedit bersamaan, notifikasi bisa menyebut orang yang salah (tetapi selalu penulis sah halaman itu) sebagai pengirim.
- **G26.** (revised) Ruling: revisi halaman menyimpan isi **sebelum** simpan pemicunya (bukan sesudah), dibuat paling sering sekali per jam dan setiap kali simpan memperpendek teks lebih dari 50%, tanpa `ydoc_state`, maks. 200 per halaman dan 30 hari; hanya bisa dipratinjau/disalin — menangkap isi tepat sebelum penghapusan tidak sengaja, dan state Yjs penuh per jam akan membengkakkan DB dan backup hingga ratusan MB per halaman — mengembalikan isi lama butuh salin-tempel.
- **G27.** Ruling: notifikasi halaman memakai `item_id`/`item_key`/`item_title` = `""` (bukan null) ditambah `target`, `page_id`, `page_title` — bundle web Fase 2 yang masih terbuka tidak crash membaca string kosong — notifikasi halaman di tab lama tampil tanpa judul task sampai dimuat ulang.
- **G28.** Ruling: hasil halaman di `/api/search` sebagai array `pages` terpisah (maks. 5), hanya scope `active`/`archived` — palette menampilkannya sebagai grup sendiri tanpa mengubah bentuk `results` yang dipakai web dan token — klien yang hanya membaca `results` tidak melihat halaman.
- **G29.** Ruling: "siapa yang sedang membuka halaman" di daftar halaman berasal dari presence proyek (kunci `page_id` baru), bukan dari collab — presence sudah tersinkron di halaman proyek; collab hanya tahu dokumen yang sedang dibuka — orang yang membuka halaman lewat tautan langsung tanpa langganan proyek tidak tampil di daftar (di editor tetap tampil lewat awareness).
- **G50.** Ruling: bila collab tidak dikonfigurasi (env kosong), Halaman tetap bisa dibuat, diberi judul, dibaca, dan dicari, tetapi isi hanya-baca dengan pesan "edit bersama sedang tidak tersedia" — instalasi dev/uji dan jendela rollback tetap berjalan — tidak ada.
- **G56.** Ruling: email mention halaman memakai preferensi jenis `mentioned` yang sudah ada — tanpa jenis preferensi baru di Pengaturan — user yang ingin email mention task tetapi bukan halaman tidak bisa memisahkannya.
- **G57.** Ruling: satu instance collab tanpa Redis/sinkron antar-instance — sesuai skala ±50 orang dan spec (satu instance api) — collab menjadi titik tunggal; restart aman menurut G21.

**Token API**
- **G30.** Ruling: token hanya berlaku di rute yang tercantum di `server/routes_token.go` (§5.8.3); semua rute lain, WebSocket `/ws`, collab, dan semua endpoint admin menolaknya dengan 403 `token_not_allowed` walaupun pemiliknya admin — daftar izinkan (allowlist) lebih aman daripada daftar larangan, dan menjadi sumber kebenaran OpenAPI — integrasi yang butuh endpoint lain menunggu rute itu ditambahkan ke tabel.
- **G31.** (revised) Ruling: scope hanya `read` dan `write` (tulis mencakup baca); token tidak bisa menghapus apa pun, mengarsipkan, mengubah intake, mengunggah, mengubah data pemohon, atau memicu email apa pun ke pemohon (G61) — skrip yang salah atau token yang bocor tidak bisa merusak data permanen atau menjadikan pm-app relay email ke orang di luar tim — skrip pembersihan dan alur pemohon harus dijalankan di UI.
- **G32.** (revised) Ruling: kedaluwarsa wajib, pilihan 30/90/365 hari (bawaan 90, tanpa "tanpa kedaluwarsa"); membuat token butuh password saat ini dan mengirim email pemberitahuan ke pemilik; maks. 20 token aktif per user — sesi curian atau XSS tidak boleh langsung menjadi kredensial permanen tanpa diketahui pemilik — skrip jangka panjang harus diperbarui tokennya setidaknya setahun sekali.
- **G33.** (revised) Ruling: nonaktifkan user, reset password, `admin reset-password`, dan mengaktifkan kembali user mencabut semua token user itu (lewat `RevokeAllForUser` dengan alasan), dan token juga terikat `pw_fingerprint` (G72) — akun yang diambil alih tidak boleh meninggalkan token yang dibuat penyerang, termasuk bila reset terjadi saat api di-rollback — integrasi berhenti setelah reset password dan harus dibuat ulang.
- **G34.** (revised) Ruling: 600 request per menit per token dan 1.200 per menit per user untuk semua tokennya, per proses — cukup untuk sinkronisasi skrip, membatasi skrip yang macet, dan 20 token tidak bisa melipatgandakan batas — skrip sinkron massal harus mengatur jeda.
- **G35.** (revised) Ruling: admin bisa melihat dan mencabut semua token; tidak ada tabel audit, tetapi baris token menyimpan `created_at`/`created_ip`, `last_used_at`/`last_used_ip`, `revoked_*`, dan dihapus 30 hari setelah tidak aktif (G67) — audit log adalah fitur berbayar Plane yang ditunda (spec §3); kolom ini cukup untuk memutuskan pencabutan, dan IP adalah data pribadi yang tidak perlu disimpan lama — tidak ada jejak setiap request token.
- **G36.** Ruling: perubahan lewat token tercatat atas nama pemilik dengan label "{nama} (API)" — tim bisa membedakan aksi skrip dari aksi manusia tanpa kolom baru — komentar lewat token tampil sebagai komentar pemilik (aktivitasnya berlabel API).

**Webhook**
- **G37.** Ruling: webhook per proyek, dibuat dan dikelola admin, pemiliknya pembuat, maks. 10 per proyek — webhook mengirim data proyek ke luar dan menyentuh jaringan; admin sudah mengelola pengaturan proyek — anggota biasa harus meminta admin.
- **G38.** (revised) Ruling: satu event per POST, berurutan per webhook, setidaknya sekali, maks. 4 webhook dikirim bersamaan dengan penjadwalan adil (G71); pengiriman ganda mungkin saat failover pemimpin, dan penerima wajib dedup `X-PM-Delivery` — penerima sederhana (bot chat) mudah ditulis dan urutan terjaga; klaim "tidak pernah ganda" tidak bisa dijamin tanpa transaksi terdistribusi — satu penerima lambat menahan antreannya sendiri.
- **G39.** Ruling: retry 10 dtk, 30 dtk, 2 mnt, 10 mnt, 30 mnt, 1 jam, lalu tiap 2 jam sampai 24 jam, kemudian berhenti (`failing`) sampai admin melanjutkan — memenuhi "dicoba ulang setelah 500" dengan cepat tanpa membanjiri penerima yang mati — penerima yang mati lebih dari 24 jam butuh tindakan admin.
- **G40.** Ruling: prune menahan event untuk kursor webhook paling lama 7 hari di atas retensi 30 hari dan paling banyak 200.000 event per proyek; lewat batas itu event dipangkas dan webhook mendapat keadaan gap + event `webhook.gap` — tabel `project_events` tidak boleh tumbuh tanpa batas karena satu penerima mati — penerima yang mati > 37 hari kehilangan event dan harus sinkron ulang lewat API.
- **G41.** (revised) Ruling: URL webhook wajib https; alamat tujuan diperiksa saat dial dengan **daftar izin positif** (IPv4 global unicast di luar registri special-purpose IANA, IPv6 di `2000::/3` di luar registri itu, alamat tertanam diperiksa sebagai IPv4), port ikut diperiksa, tanpa proxy dan redirect; pengecualian hanya lewat env operator `WEBHOOK_ALLOW_HOSTS`, yang tidak pernah bisa membuka loopback, link-local/metadata, subnet compose, atau listener internal; pesan galat seragam untuk "tidak resolve" dan "terlarang" — daftar tolak selalu tertinggal dari rentang khusus baru, dan admin aplikasi tidak boleh bisa menjangkau jaringan internal server — bot chat di jaringan kantor butuh operator server untuk mengizinkannya.
- **G42.** (revised) Ruling: rahasia webhook (`whsec_…`, 32 byte acak) disimpan apa adanya di DB (dibutuhkan untuk menandatangani), hanya ditampilkan sekali, bisa diputar dengan masa tumpang 24 jam **atau** langsung (untuk kebocoran); README Restore meminta memutar rahasia bila dump bocor — tanpa kunci enkripsi tambahan yang harus dikelola dan dipulihkan bersama backup; dump DB sudah berisi data sensitif (spec §8.5) — siapa pun yang membaca dump bisa memalsukan tanda tangan webhook sampai rahasia diputar.
- **G43.** (revised) Ruling: payload publik v1 dibangun dari struct dengan daftar kunci eksplisit; tidak pernah memuat email (anggota maupun pemohon), nama pemohon, deskripsi task, `client_mutation_id`, badan komentar pemohon, maupun badan komentar yang dikirim ke pemohon (`body_text: null`, `body_omitted`); pemohon hanya `has_requester` dan aktor `{type:"requester"}` — teks bebas pemohon dan balasan kepadanya hampir selalu memuat nama, tanda tangan, atau nomor telepon — integrasi yang butuh percakapan pemohon harus memakai API dengan token.
- **G44.** (revised) Ruling: yang diteruskan hanya tipe di §5.9.7; `activity.*`, `intake.*`, `view.*`, `project.members_changed`, simpan isi halaman, komentar `kind='system'`, dan event komentar/lampiran/relasi milik item yang sedang (atau terhapus saat) di Intake tidak diteruskan — aktivitas dan triase adalah data internal, dan penerima tidak pernah melihat item Intake lewat `item.created` — penerima tidak tahu isi halaman berubah (judul dan halaman baru tetap diteruskan).
- **G45.** (revised) Ruling: `admin after-restore` memindah kursor setiap webhook ke `event_seq` baru, mencatat gap `restore`, **menjeda** semua webhook sampai admin menekan Lanjutkan, dan mencetak token aktif dengan opsi `--revoke-tokens` — event lama mungkin sudah terkirim dan nomornya tidak lagi bermakna; restore bisa menghidupkan webhook dan token yang dihapus/dicabut setelah backup — admin harus melanjutkan setiap webhook secara manual setelah restore.
- **G58.** Ruling: jawaban 410 Gone menjeda webhook (`paused`, alasan `gone`) tanpa retry — konvensi umum "endpoint ini sudah tidak ada" — penerima yang salah memakai 410 untuk error sementara harus dilanjutkan manual.
- **G59.** (revised) Ruling: sebelum setiap putaran, pemilik webhook harus aktif dan bisa melihat proyek; turun dari admin tidak menghentikan webhook; mengubah URL menjadikan pengubah pemilik (G79) — yang dijaga adalah akses data orang yang memilih tujuan, bukan hak kelola; admin lain bisa mengambil alih — webhook milik mantan admin tetap berjalan sampai dihapus, diubah, atau diambil alih.

**Impor**
- **G46.** (revised) Ruling: task impor memakai tanggal dibuat dan tanggal selesai/batal asli; task yang tujuannya Selesai/Dibatalkan mendapat dua baris riwayat (status terbuka pertama di tanggal dibuat, lalu tujuan di tanggal selesai/batal) — analitik dan riwayat tidak melonjak pada hari impor, dan "status pada T" terdefinisi sebelum tanggal selesai — task impor bisa muncul di ember sebelum proyek dibuat; diterima.
- **G47.** (revised) Ruling: impor Jira/Linear khusus admin, diurai di server dalam dua langkah (preview, impor), satu transaksi, satu `project.resync`, satu impor/preview per proses — sama dengan importer Trello; satu parser yang diuji; memori proses dibagi dengan pratinjau gambar — impor 5.000 issue menahan penulisan proyek itu hingga ±1 menit, dan impor kedua harus menunggu.
- **G48.** Ruling: Epic Jira menjadi modul (anaknya anggota modul), Component/s menjadi modul, Sprint tidak diimpor — Epic dan komponen adalah pengelompokan fitur (= modul); CSV Jira tidak memuat tanggal sprint — sprint lama harus dibuat ulang manual bila dibutuhkan.
- **G49.** Ruling: Project Linear menjadi modul; Cycle Linear menjadi siklus hanya bila berkas berisi satu Team dan tanggalnya tidak bertumpuk (siklus yang sudah berakhir boleh dibuat importer); issue Triage menjadi permintaan Intake (bisa dimatikan) — memetakan konsep Linear ke padanan terdekat tanpa melanggar aturan siklus — ekspor multi-team kehilangan siklusnya.
- **G51.** (revised) Ruling: impor ulang melewati issue yang kuncinya sudah pernah diimpor ke proyek itu, **termasuk** yang sudah dihapus di pm-app (dilaporkan terpisah); deskripsi Jira (wiki markup), Linear (Markdown), dan badan komentar diimpor sebagai teks biasa tanpa tautan — impor bisa diulang dengan aman, dan task yang sengaja dihapus tidak hidup lagi; konversi markup ke dokumen TipTap rawan — format tebal/daftar dari sumber tampil sebagai teks markup.

**OpenAPI**
- **G52.** (revised) Ruling: spesifikasi OpenAPI 3.0.3 ditulis tangan, `openapi.json` dihasilkan `go generate` dan di-embed, dikunci satu suite kontrak di `server`; disajikan di `GET /api/openapi.json` dan halaman `/docs/api` yang wajib login atau token, dirender komponen sendiri — `kin-openapi` belum mendukung penuh 3.1; aplikasi internal tidak perlu memublikasikan permukaan API; menghindari bundle besar dan CSP tambahan — tampilan dokumentasi lebih sederhana daripada Swagger UI/Scalar; fitur JSON Schema 2020-12 tidak tersedia.
- **G53.** Ruling: tanpa prefiks `/api/v1`; token memakai path `/api` yang sama, dan perubahan berikutnya hanya aditif — tidak ada handler ganda — perubahan yang memecah kompatibilitas di masa depan butuh path baru.

**Ruling baru dari review (G61–G94)**

*Token, prinsipal, dan rute*
- **G61.** Ruling: lewat token, field `requester_name`/`requester_email` pada create/PATCH, `move` yang rencana `workflow`-nya mengantrekan email pemohon (masuk Menunggu Konfirmasi, Done yang dialihkan, atau Dibatalkan pada task berpemohon), dan komentar `to_requester` semuanya 403 `token_not_allowed`; keputusan diambil dari rencana `workflow.PlanMove` di bawah kunci — builder check #2 dan Security M2 sama-sama menemukan jalur email ke luar; memblokir (bukan diam-diam tanpa email) adalah opsi yang lebih ketat dan tidak membuat pemohon tertinggal tanpa kabar — skrip tidak bisa menjalankan alur pemohon; dilakukan di aplikasi.
- **G62.** Ruling: `project_events` mendapat `actor_kind` (`member`/`requester`/`system`) dan `actor_via` (`api`) di 0029, diisi `events.Emit` dari `items.Actor` dan prinsipal; baris tanpa nilai dibaca `actor_user_id` ada → `member`, selain itu `system`; tanpa backfill — payload webhook v1 tidak bisa membedakan pemohon, sistem, dan token tanpa itu — event sebelum 0029 dan dari image Fase 2 tidak bisa membedakan pemohon dari sistem (keduanya `system`).
- **G63.** Ruling: `auth.RequireUser` membaca `RoutePattern()` + metode dan mencocokkannya ke tabel `routes_token.go`; `RequireUserOrToken` tidak dibuat dan `Mount` yang ada tidak diubah — scope tertulis di satu tempat dan lane 3c tidak menyentuh ±15 paket — rute baru yang lupa masuk tabel otomatis menolak token (aman secara bawaan).
- **G72.** Ruling: token menyimpan `pw_fingerprint` (SHA-256 `password_hash` saat dibuat) dan lookup mensyaratkan kecocokannya; mengaktifkan kembali user mencabut token — reset password oleh image mana pun (termasuk Fase 2 saat rollback) mematikan token tanpa kode rekonsiliasi — mengganti algoritme hash password kelak akan mencabut semua token.
- **G75.** Ruling: semua cek visibilitas menerima prinsipal (`auth.User` lengkap dengan `Token`), dan test pemindai melarang `CanViewProject`/`pm_visible_project_ids`/`pm_can_view_project` di luar `projects/access.go` di paket yang punya rute token — batas proyek token yang bergantung pada setiap titik panggil pasti terlewat di salah satunya — refactor kecil di `attachments`, `views`, `realtime`.
- **G80.** Ruling: hanya skema `Bearer` yang masuk cabang token (skema lain diabaikan, cek Origin tetap berlaku); format dan checksum diperiksa sebelum DB; 401 `invalid_token` dibatasi per IP; prinsipal token berperan efektif `member` — `Authorization: Basic` dari proxy kantor tidak boleh membuat seluruh aplikasi 401; tidak ada cabang `Role == "admin"` yang bisa aktif lewat token — tidak ada.
- **G67.** Ruling: baris token yang dicabut atau kedaluwarsa dihapus 30 hari kemudian beserta IP-nya (job `token-housekeeping`) — sama dengan jendela yang ditampilkan UI, dan IP adalah data pribadi (opsi lebih ketat dari 90 hari di builder check #12) — riwayat token lebih lama dari 30 hari tidak ada.

*Halaman dan collab*
- **G68.** Ruling: simpan collab monoton: penyimpan single-flight per dokumen yang meng-encode ulang state saat itu di setiap percobaan, `base_rev` dengan `UPDATE … WHERE content_rev = $base_rev` (409 `stale_store` → collab menggabungkan state DB lalu simpan ulang), dan `lock_timeout` 3 detik (503 `page_busy`) — tanpa itu dua simpan tertunda saat api restart bisa commit terbalik dan state lama menimpa yang baru (Backend C1) — satu bolak-balik tambahan saat konflik.
- **G69.** Ruling: simpan isi meng-emit `page.updated` paling sering sekali per 60 detik per halaman; "Tersimpan" di editor datang dari pesan `saved` collab — tanpa penggabungan, lima halaman yang diketik bersamaan menulis ±150 event/menit dan tab papan yang tertidur cepat melewati `maxReplay` — "Diubah … lalu" di daftar halaman bisa tertinggal ≤ 60 detik.
- **G70.** Ruling: teks pencarian halaman dibatasi 128 KiB (di Go dan lewat `left()` di kolom generated), simpan yang tidak mengubah state dilewati, dan error data Postgres menjadi 422 — batas tsvector 1 MiB yang belum terbukti aman di 512 KiB dan biaya hitung ulang di bawah kunci proyek; opsi lebih ketat dari 256 KiB — isi halaman setelah 128 KiB pertama tidak bisa dicari (tetap tersimpan utuh).
- **G73.** Ruling: endpoint internal hanya melayani halaman yang punya hibah hidup (`collab_grants`, ditulis saat token collab diterbitkan); `editor_ids` disaring ke pemegang hibah tulis; rahasia dipisah per arah — collab mem-parse biner dari internet, jadi bila jatuh ia hanya boleh menyentuh halaman yang sedang dibuka dan tidak boleh memalsukan pengirim notifikasi — satu tabel kecil dan tiga rahasia untuk dikelola.
- **G74.** Ruling: render adalah gerbang: skema TipTap ketat (atribut tetap, tautan http/https/mailto, mention dari id), Go menormalkan `content` sebelum disimpan, dan CSP ber-nonce untuk seluruh aplikasi dikerjakan di 3a — update Yjs mentah melewati UI editor, dan aplikasi belum punya CSP di luar `/r/*` — atribut/node yang tidak dikenal dari klien buatan sendiri tidak tampil (teks tetap).
- **G76.** Ruling: periksa ulang collab menilai (halaman, user, **sesi**): sesi hilang/kedaluwarsa atau user nonaktif → `none` — logout dan reset password tidak boleh bergantung pada satu pemberitahuan yang bisa hilang — satu join ke `sessions` per pemeriksaan.
- **G77.** Ruling: collab membatasi koneksi pra-autentikasi, laju per koneksi, ukuran sebelum update diterapkan, awareness, jumlah dokumen, dan total perubahan belum tersimpan; bila batas global tercapai, koneksi baru ditolak, proses tidak dimatikan — satu penulis tidak boleh bisa membuat collab OOM dan menghilangkan perubahan semua orang — saat sangat sibuk, pembuka halaman baru menunggu.
- **G78.** Ruling: kegagalan simpan yang deterministik (422) tidak dicoba ulang; 5xx dicoba dengan backoff eksponensial maks. 60 detik, dan setelah 10 kegagalan berturut-turut editor meminta pengguna menyalin isinya — retry tanpa batas tiap 5 detik untuk kegagalan permanen hanya menahan memori — pengguna melihat peringatan saat api mati lebih dari ±2 menit.
- **G81.** Ruling: token collab diverifikasi HMAC sebelum `JSON.parse`, `jti` ditolak bila diulang dalam 65 detik, `prj` dicocokkan dengan `X-Page-Project`, dan identitas caret diambil dari store anggota berdasarkan `user.id` koneksi — mencegah token diputar ulang dan nama kursor dipalsukan — tidak ada.
- **G82.** Ruling: maks. 20 notifikasi mention halaman per aktor per jam, dan maks. satu email mention per (penerima, halaman) per jam — hapus-ketik ulang @semua orang tidak boleh menjadi alat spam email — mention berulang dalam satu jam hanya tampil di inbox.
- **G85.** Ruling: collab hanya di jaringan internal (`collab_edge` bersama Caddy, `collab` bersama api), subnet `backend` dipatok, dan alamat listener internal wildcard ditolak `config.Load`; dev memakai 127.0.0.1 dan rahasia acak — collab tidak butuh egress internet, dan VM dev dipakai bersama — satu jaringan compose tambahan.
- **G91.** Ruling: halaman yang dihapus saat sedang diedit menampilkan alertdialog dengan **Salin isi sebagai teks** dari dokumen lokal, **Buka Sampah**, dan **Kembali ke daftar** — `evict` membuang ketikan terakhir yang belum tersimpan; pengguna harus bisa menyelamatkannya dan tahu halaman bisa dipulihkan — tidak ada.
- **G93.** Ruling: di rute editor halaman, chip editor menjadi satu-satunya pemberitahuan sambungan (bilah sistem tidak tampil untuk `reconnecting`), dan copy bilah sistem tidak lagi memakai kata "Halaman" untuk halaman web — dua pemberitahuan sekaligus membingungkan, dan "Halaman" kini nama fitur — tidak ada.

*Webhook*
- **G71.** Ruling: satu putaran pengiriman per webhook dibatasi 20 event atau 15 detik lalu kembali ke antrean round-robin; satu dari empat slot dicadangkan untuk penerima cepat (rata-rata < 1 detik) — empat penerima lambat tidak boleh menahan semua webhook lain melewati 5 detik — penerima yang lambat mengejar antreannya lebih lama.
- **G79.** Ruling: admin yang mengubah URL webhook menjadi pemiliknya dan harus lolos cek akses saat itu — data harus mengalir ke tujuan pilihan orang yang aksesnya diperiksa saat kirim — pemilik berganti tanpa persetujuan pemilik lama (keduanya admin; dicatat di UI).
- **G92.** Ruling: `X-PM-Delivery` = `<webhook>.<seq>.<8 hex hash(project, seq, created_at)>` (gap: `<webhook>.gap.<to_seq>`), stabil di semua retry, dan `t` tanda tangan dibuat ulang setiap percobaan — penerima yang dedup tidak boleh membuang event baru bila seq dipakai ulang setelah restore yang tidak lengkap, dan retry > 5 menit tidak boleh ditolak penerima yang patuh — identitas lebih panjang dari sekadar seq.
- **G94.** Ruling: **ditolak**: opsi per webhook `include_requester_conversation` (saran opsional Security H3.2) tidak dibuat — opsi yang lebih ketat untuk data pribadi; percakapan pemohon tersedia lewat API dengan token bagi yang berhak — integrasi seperti "kirim balasan pemohon ke chat tim" tidak bisa dibuat dengan webhook saja.

*Analitik, impor, proses*
- **G64.** Ruling: kenaikan protokol 4 api dan web di-merge ke `feat/fase-3` dalam satu merge tanpa E2E di antaranya; tidak ada lane yang memigrasi DB persisten mana pun ke nomor di atas migrasi yang belum di-merge, dan `make e2e-reset` men-drop DB E2E setelah setiap merge yang membawa migrasi bernomor lebih kecil — golang-migrate tidak pernah menjalankan nomor yang lebih kecil dari versi DB, dan web protokol 3 terhadap api 4 menampilkan bilah "Versi baru…" di semua E2E (F16) — urutan merge lane sedikit lebih kaku.
- **G65.** Ruling: importer Trello mulai mengisi `import_source='trello'`, `import_ref = card.id` dan melewati duplikat seperti Jira/Linear — satu aturan impor ulang untuk ketiga sumber — task Trello yang diimpor sebelum Fase 3 tidak dikenali sebagai duplikat.
- **G66.** Ruling: preview menerima CSV mentah (`text/csv`), impor menerima `multipart/form-data` (berkas + JSON pemetaan); berkas ≤ 20 MiB, body ≤ 21 MiB — CSV yang di-escape JSON bisa melewati batas body padahal UI menjanjikan 20 MB — bentuk request berbeda dari importer Trello.
- **G83.** Ruling: komentar impor disimpan dengan label saja (tanpa `author_user_id`), `member_map` divalidasi seperti penerima tugas, batas komentar diturunkan ke 20.000, dan satu impor/preview berjalan per proses — admin tidak boleh bisa membuat komentar atas nama orang lain, dan transaksi impor memegang kunci proyek — komentar impor tidak tertaut ke profil anggota.
- **G84.** Ruling: `sv` di analitik hanya view bersama proyek itu atau view pribadi milik pemanggil; `filter=` maks. 8 KiB; limiter analitik dan preview impor dihitung per user, bukan per token — view pribadi orang lain tidak boleh bisa dipakai, dan satu user tidak boleh melipatgandakan batas dengan banyak token — tidak ada.

*UI*
- **G86.** Ruling: Tabel, Kalender, dan Gantt memakai `QuickAdd` yang sama (Tabel: baris di bawah header; Kalender: di atas grid + tombol "+" per hari dengan tenggat terisi; Gantt: di atas panel kiri) — `N`, palette "Buat task baru", dan `EmptyProject` mengandalkan `data-quick-add` — satu baris tambahan di setiap tata letak.
- **G87.** Ruling: urutan tab proyek Task · Siklus · Modul · Intake · Halaman · Analitik · Arsip — lencana Intake (permintaan menunggu) tetap terlihat di 390 px — Halaman sedikit lebih jauh di tab.
- **G88.** Ruling: dialog yang menampilkan rahasia sekali (token, rahasia webhook baru dan hasil putar ulang) tidak tertutup lewat overlay dan meminta konfirmasi bila ditutup sebelum disalin; putar ulang rahasia butuh konfirmasi — rahasia yang hilang memaksa cabut-buat ulang dan meninggalkan token aktif yang tak terpakai — satu klik tambahan.
- **G89.** Ruling: impor Jira/Linear memakai stepper lima langkah yang sama dengan Trello dan keadaan "belum pasti" (`UNCERTAIN`) untuk jaringan putus/timeout — dua importer di satu halaman harus terasa satu produk, dan impor yang mungkin sudah commit tidak boleh ditampilkan sebagai gagal — lebih banyak langkah daripada satu halaman.
- **G90.** Ruling: semua layar baru memakai `LoadFailed`/`EmptyState` bersama, copy gagal tab Task menjadi "Task tidak bisa dimuat." untuk kelima tata letak, dan token warna baru `--cat-*`/`--chart-*`/`--surface-muted`; warna status/label pilihan user tidak pernah dipakai sebagai isi grafik atau bar — keadaan per layar yang ditulis terpisah berbeda-beda (pelajaran Fase 2), dan warna pilihan user tidak dijamin kontrasnya — warna bar Gantt tidak mengikuti warna status kustom.

## 7. Keputusan sebelumnya yang tetap berlaku, dan yang diserahkan ke builder

**Tetap berlaku:**
- **Roadmap (atas nama pemilik):** impor Jira/Linear lewat CSV ekspor (bukan API); token disimpan sebagai hash dengan scope, per proyek, `last_used_at`, dan cabut; Bearer melewati cek Origin hanya bila diautentikasi token; endpoint admin tidak lewat token; collab memuat/menyimpan hanya lewat Go; payload webhook berversi tanpa email pemohon dan aktivitas internal; `after-restore` mereset kursor.
- **Desain 2:** bentuk dan aturan pemanggilan `pm_visible_project_ids`; ambang operasi massal 100 item; satu definisi `reason`; DTO ringkas tanpa deskripsi; evaluator filter Go dengan vektor bersama (kini dipakai analitik); kuota unggah dan throttle email pemohon; batas 500 siklus/modul dan 100 relasi per task (berlaku juga untuk impor).
- **Spec:** satu pintu status (§8.3), pemohon hanya melihat judul, catatan, status, dan komentar yang dikirim (§6.3); halaman pemohon tidak menampilkan apa pun dari Fase 3 (test daftar kunci JSON publik tetap); sesi di DB tanpa JWT (§8.5); backup `pg_dump` + uploads.

**Diserahkan ke builder:**
- Pembagian blok menjadi task dan urutan di dalam blok, selama nomor migrasi tetap seperti §5.0.2, aturan lane G64 dipatuhi, dan tiap task bisa direview sendiri.
- Versi pustaka (`@tanstack/react-virtual`, `@hocuspocus/server`/`provider`, ekstensi TipTap collaboration, `y-prosemirror`, `kin-openapi`), selama lisensinya MIT/Apache/BSD.
- Geometri dan algoritme jalur panah Gantt, selama fungsi murninya di `web/src/lib/gantt.ts` diuji dan anggaran §8 terpenuhi.
- Bentuk grafik analitik dan pembagian komponen, selama warna lewat token §5.0.7, ada ringkasan teks, tabel alternatif, label langsung, dan tooltip keyboard.
- Nilai hex token `--cat-*`/`--chart-*`, selama lolos kontras 3:1 dan validator palet deuteranopia, lalu dicek UI Designer.
- Indeks tambahan untuk analitik dan pencarian halaman, setelah EXPLAIN pada seed (§5.0.6), di migrasi blok masing-masing.
- Nama query sqlc dan bentuk tipe internal paket baru.
- Format peringatan impor (kode dan pengelompokan), selama pesan berbahasa Indonesia dan dibatasi jumlahnya.
- Ukuran antrean `collab.Notifier` dan `webhooks.Notifier`, selama tertulis di doc comment dan kehilangan pemberitahuan ditutup oleh periksa ulang berkala.
- Tempat aturan pemindai rahasia untuk pola token (`pm_…`) di CI, dan sumber/tanggal tabel special-purpose IANA di `egress.go`.

**Yang tidak diserahkan** (sudah diputuskan): mode rute dan pengikatan ke tabel token lewat `RoutePattern` (§5.8.2–5.8.3, G63), penghapusan header `Cookie` pada request token, larangan token di jalur email pemohon (G61), urutan cek visibilitas (§5.8.4), pemeriksaan SSRF di dial dengan daftar izin positif dan lantai (§5.9.4), daftar kunci dan aturan lewati payload publik (§5.9.7), batas prune 7 hari/200.000 (G40), debounce collab, single-flight, dan `base_rev` (G21, G68), batas 2 MiB sebelum apply (G22), hibah collab (G73), normalisasi `content` dan CSP (G74), periksa ulang 60 detik dengan sesi (G23, G76).

## 8. Kriteria selesai Fase 3

**Kriteria dari roadmap ("Selesai bila"):**
- **Dua browser mengedit Halaman bersama tanpa karakter hilang setelah `collab` di-restart.** E2E dua konteks:
  1. A dan B membuka halaman yang sama; masing-masing mengetik 300 karakter acak berlabel (A: `a0001…`, B: `b0001…`) dengan jeda 20 ms;
  2. di tengah ketikan proses collab E2E dimatikan dengan SIGTERM, lalu (varian kedua) dengan SIGKILL; A dan B terus mengetik selama collab mati (chip "Menyambung ulang…");
  3. collab dinyalakan lagi; keduanya tersambung ≤ 5 detik;
  4. setelah "Tersimpan": isi editor A = isi editor B = `pages.content_text` di DB, dan memuat semua 600 penanda.

  Ditambah varian ketiga: **api** (bukan collab) di-restart selama ±15 detik saat keduanya mengetik, sehingga dua simpan tertunda menumpuk; hasil akhirnya sama (Backend C1). Halaman dibuka ulang di konteks C setelah restart menampilkan isi yang sama. Ketikan muncul di browser lain ≤ 300 ms p95 (diukur di E2E, dilaporkan).
- **Pencarian menemukan isi Halaman.** E2E: kata unik diketik di halaman → dalam ≤ 15 detik Ctrl+K menemukannya di grup "Halaman" dengan cuplikan; test Go `search` untuk judul, isi (`indonesian` stem), halaman terhapus tidak muncul, scope `archived`, dan teks setelah 128 KiB tidak terindeks.
- **Non-anggota ditolak di semua jalur, termasuk Halaman, token API, dan payload webhook** (makna "403" menurut G1). Test Go matriks: proyek publik/privat × anggota/non-anggota × admin anggota/admin bukan anggota × anggota yang baru dikeluarkan × proyek yang baru diubah privat × (sesi, token semua proyek, token per proyek, token baca) atas:
  - semua endpoint halaman, `collab-token`, revisi, sampah, `/internal/collab/load|store|check` (`check` mengembalikan `none`; `load`/`store` tanpa hibah → 403);
  - `/api/search` (item dan `pages`), lookup, analitik proyek dan overview, `GET /api/projects`;
  - semua endpoint webhook;
  - **setiap** rute di tabel token dengan token per proyek terhadap id dari proyek lain yang terlihat oleh pemilik (→ 403 `token_project_forbidden`, tanpa data).

  Harapan: status ∈ {403, 404} sesuai G1 dengan kode yang terdokumentasi, body tanpa data; respons 404 "tersembunyi" dan "tidak ada" identik byte demi byte. Ditambah:
  - E2E: anggota yang dikeluarkan dari proyek privat saat editor halaman terbuka ditutup koneksinya ≤ 5 detik (pemberitahuan) dan dialog "Anda tidak lagi punya akses…" tampil;
  - test collab tanpa pemberitahuan (antrean `collab.Notifier` dimatikan): anggota dikeluarkan → koneksi ditutup ≤ 65 detik; **reset password** dan **logout** → koneksi sesi itu ditutup ≤ 65 detik (G76);
  - test webhook: pemilik dikeluarkan → `owner_lost`, tidak ada POST berikutnya; fuzz PII §5.9.7 (kolom pemohon, badan balasan pemohon, balasan `to_requester`, komentar/lampiran/relasi di item Intake) tidak menemukan string rahasia di payload mana pun;
  - **test pemindai** cek visibilitas (G75);
  - test EXPLAIN: `pm_principal_project_ids` di-inline untuk kasus sesi (tanpa `api_tokens`) dan token (dengan `api_tokens`), juga dengan `plan_cache_mode = force_generic_plan`, dan setara dengan `pm_visible_project_ids` saat token NULL.
- **Webhook terkirim ≤ 5 detik dengan tanda tangan valid dan dicoba ulang setelah 500.** Test integrasi Go dengan penerima `httptest` (lewat `WEBHOOK_TEST_LOOPBACK=1` di env uji): perubahan task → POST diterima ≤ 5 detik setelah commit (p95 ≤ 2 detik dari 50 percobaan), `X-PM-Signature` diverifikasi dengan rahasia, `X-PM-Delivery` sesuai G92; penerima menjawab 500 dua kali lalu 200 → event yang sama dikirim tiga kali dengan `X-PM-Delivery` yang sama dan `t` yang berbeda, percobaan kedua 8–12 detik setelah yang pertama, kursor maju hanya setelah 200, event berikutnya tidak mendahului. **Keadilan:** tiga penerima lambat (9 detik per POST) + satu penerima cepat → yang cepat tetap ≤ 5 detik (G71). E2E: Pengaturan › Webhook menampilkan "Mencoba ulang" lalu pengiriman 500 dan 200.
- **Contoh CSV Jira dan Linear berhasil diimpor.** Fixture di `api/internal/importer/jira/testdata/` dan `linear/testdata/`: ekspor nyata yang dianonimkan (Jira "all fields" dengan kolom berulang, komentar, tautan, epic, sub-task, tanggal format `dd/MMM/yy`; Linear dengan triage, cycle, project, parent, archived) ditambah kasus rusak (bukan UTF-8, kolom wajib hilang, > 5.000 baris, sel > 64 KiB, > 20.000 komentar). Test Go memeriksa hasil per baris, dua baris riwayat untuk issue selesai, komentar tanpa `author_user_id`, dan triage menjadi Intake `pending`; E2E mengimpor kedua contoh lewat stepper dan membuka papan; impor kedua kali (juga setelah satu task dihapus) melaporkan semua sebagai duplikat; impor Trello kedua kali juga.
- **Semua suite hijau** (`make test-api`, `make test-web`, `make test-collab`, `make e2e`). **Reality Checker lulus.**

**Anggaran terukur** (production build, Chromium, mesin dev, seed §5.0.6; dilaporkan dengan angka):
- **Tabel 1.200 baris:** render pertama ≤ 150 ms setelah snapshot siap; gulir terprogram 5 detik tanpa long task > 50 ms; DOM ≤ 60 baris; edit → nilai tampil ≤ 50 ms; browser lain < 1 detik.
- **Kalender:** ganti bulan ≤ 100 ms; lepas seret → tampil ≤ 50 ms; browser lain < 1 detik.
- **Gantt 1.200 baris, 300 relasi:** render pertama ≤ 200 ms; seret bar tanpa long task > 50 ms; panah viewport ≤ 10 ms per frame.
- **Analitik:** p95 server proyek ≤ 300 ms (10.000 item, 60.000 riwayat, rentang 12 bulan, dengan dan tanpa filter, cache hangat dan dingin); overview ≤ 800 ms; dilaporkan bersama EXPLAIN.
- **Halaman:** EXPLAIN ANALYZE `store` pada halaman dengan teks 128 KiB < 100 ms; 100 simpan dalam 60 detik → ≤ 2 event `page.updated`; ukuran `page_revisions` dan WAL dari simulasi 30 hari dilaporkan.
- **Token:** overhead autentikasi token p95 ≤ 5 ms (lookup `token_hash` + daftar proyek dalam satu query).
- **Impor:** preview 5.000 issue ≤ 5 detik; impor 5.000 issue + 20.000 komentar ≤ 60 detik.
- **Snapshot:** 200 halaman menambah ukuran snapshot proyek 1.200 kartu ≤ 5%.

**Tambahan dari desain ini:**
- **Prinsipal:** test rute §5.8.2 (setiap rute di luar tabel menolak token; setiap entri tabel terdaftar; Bearer + cookie admin → 403; `Bearer` rusak + cookie → 401; `Basic` + cookie + Origin → dilayani sebagai sesi; cookie tanpa Origin → 403 `bad_origin`; rute publik dan `/api/healthz` dengan token → 403). Token dicabut, kedaluwarsa, pemilik dinonaktifkan, setelah reset password, dan setelah `password_hash` diubah langsung di DB (meniru image Fase 2) → 401. Token per proyek: proyek lain → 403 `token_project_forbidden`, dan tidak muncul di `/api/projects`, pencarian, maupun overview. Membuat token tanpa/ dengan password salah → 403; email pemberitahuan masuk outbox.
- **Jalur pemohon lewat token (G61):** create/PATCH dengan field pemohon, move ke Menunggu Konfirmasi, Done pada task berpemohon, Dibatalkan pada task berpemohon, dan komentar `to_requester` lewat token → 403 tanpa baris outbox; move task tanpa pemohon dan tutup tanpa konfirmasi → 200.
- **Collab:**
  - Go: dua `store` dengan `base_rev` sama → satu 200 dan satu 409; state tidak berubah → tanpa `UPDATE` dan tanpa event; 410 halaman terhapus, 413 > 2 MiB, 422 isi rusak (termasuk error tsvector), 503 `page_busy` saat kunci proyek ditahan impor; revisi menyimpan state **lama**, dibuat saat teks berkurang > 50%, dibatasi 200; mention ditahan 10 menit dan 20 per aktor per jam; `editor_ids` asing → atribusi tidak berubah dan 0 notifikasi; `load`/`store` tanpa hibah → 403 dan peringatan log;
  - Vitest §5.6.7;
  - **klien Yjs mentah** (test E2E dengan skrip yang membuka WebSocket `/collab` memakai token sah) menyisipkan `href: "javascript:…"`, `data:`, atribut `class`, `onclick`, node `iframe`, dan mention dengan `label` palsu → DOM di browser kedua tidak memuat `href^=javascript`, atribut `class` dari dokumen, maupun label palsu; `pages.content` di DB sudah dinormalkan; tidak ada pelanggaran CSP;
  - listener internal menolak tanpa rahasia yang benar (termasuk rahasia arah sebaliknya) dan tidak terjangkau lewat Caddy (`smoke.sh`); `config.Load` menolak alamat wildcard dan rahasia yang sama.
- **Notifikasi halaman:** email mention halaman benar-benar terkirim lewat worker mail; halaman dihapus sebelum kirim → dibatalkan "halaman dihapus"; lencana = jumlah baris belum dibaca di daftar; maks. satu email per (penerima, halaman) per jam.
- **Analitik:** paritas "Selesai" per proyek = overview, termasuk transisi di tepi rentang (pendahulu di luar rentang) dan baris `reassign`; `sv` view pribadi orang lain → 404; `filter=` > 8 KiB → 422; paritas filter dengan Papan (`cases.json` + agregat).
- **Satu pintu status:** test pemindai `queries/*.sql` Fase 2 tetap hijau; edit status dari Tabel memunculkan dialog Menunggu Konfirmasi (E2E).
- **Webhook:**
  - unit test penjaga SSRF untuk setiap entri tabel special-purpose (termasuk Teredo, `64:ff9b:1::/48`, `::/96`, `2001:10::/28`), IPv4-mapped/NAT64/6to4, host yang me-resolve ke alamat privat, DNS rebinding (resolver uji yang menjawab publik lalu privat → ditolak saat dial), redirect 302 ke alamat privat → gagal tanpa mengikuti, `HTTPS_PROXY` di lingkungan tidak dipakai, port di luar izin ditolak saat dial, CIDR allowlist lebar tidak membuka lantai, pesan galat seragam untuk host yang tidak resolve dan host privat;
  - prune menahan event untuk kursor sampai batas G40 lalu gap + `webhook.gap`; `after-restore` → gap `restore`, semua webhook `paused` (`restore`), daftar token tercetak, `--revoke-tokens` mencabut semua; rollback-lalu-maju (prune ala Fase 2) → gap `pruned`;
  - pemimpin: koneksinya diputus (`pg_terminate_backend`) → tidak ada dua pengirim aktif lebih dari satu putaran; pengiriman ganda saat failover membawa `X-PM-Delivery` yang sama;
  - mengubah URL menjadikan pengubah pemilik.
- **Tab lama:** unit test `ProjectSync` protokol 3 (bundle Fase 2 di `src/lib/sync/legacy`) diberi rekaman event Fase 3: tanpa error, seq maju, `page.*` diabaikan; E2E tab protokol 3 menampilkan bilah "Versi baru…".
- **Rollback:**
  - `TestMigrateUpDownUp` hijau sampai 0030; `TestFase3MigrationsOnLiveData`;
  - image api `feat/fase-2` dijalankan terhadap salinan DB 0030 dengan data Fase 3 (halaman, notifikasi halaman, view `gantt`, token, webhook, event ber-`actor_kind`): `deploy/smoke.sh`, login, papan, pindah kartu, inbox (notifikasi halaman tersembunyi), view `gantt` terbuka sebagai Papan, reset password lewat image Fase 2 lalu maju lagi → token user itu 401. Dilakukan Reality Checker, hasil dilaporkan.
- **OpenAPI:** suite kontrak §5.11 hijau.
- **CSP:** E2E membuka semua layar Fase 1–3 tanpa pelanggaran CSP di konsol.
- **Keadaan UI:** setiap layar baru (Tabel, Kalender, agenda HP, Gantt, Analitik proyek dan lintas proyek, daftar/editor/sampah/riwayat Halaman, Token API, Admin › Token API, Webhook dan Pengiriman, Impor Jira/Linear, Dokumentasi API) punya keadaan memuat, kosong, dan gagal dengan copy di §5, memakai `LoadFailed`/`EmptyState`. Dicek **UI Designer** di 390, 1024, dan 1440 px, serta toolbar di 768 dan 1280 px; pemeriksaan axe lulus untuk grid Tabel, grid Kalender, bar Gantt, editor Halaman, dan dialog token/rahasia. E2E keyboard: Tab keluar dari grid Tabel dalam satu tekan; `[`/`]` mengubah tanggal mulai di Gantt; `N` membuka input cepat di ketiga tata letak baru.
- **Review:** UI Designer untuk setiap layar; **Security Architect** atau **Application Security Engineer** untuk prinsipal/token, webhook (SSRF, payload), collab (token, hibah, endpoint internal, pencabutan, render), dan CSP; **Realtime Collaboration Engineer** untuk collab; **Database Optimizer** untuk analitik, pencarian halaman, dan prune; **Code Reviewer** per task; **Reality Checker** di akhir.
- `deploy/README.md` mendapat bagian "Update ke Fase 3" dan "Rollback dari Fase 3" (§5.7).

## 9. Pembagian sub-plan

Satu rencana untuk semua blok terlalu besar (G60). Tiga sub-plan, masing-masing dengan rencana, ledger, dan Reality Checker sendiri, di branch `feat/fase-3` (lane di worktree terpisah lalu di-merge):

| Sub-plan | Blok | Migrasi | Hasil yang bisa dicoba | Agen utama |
|---|---|---|---|---|
| **3a Tampilan dan analitik** | A (termasuk CSP, token warna, `LoadFailed`/`EmptyState`, label kategori), B, C, D, E, F (+ E2E dan perf) | 0024, 0025, 0026 | Tabel, Kalender, Gantt, Analitik di proyek nyata | Frontend Developer, Backend Architect (analitik), UI Designer, Database Optimizer, Application Security Engineer (CSP), Test Automation Engineer |
| **3b Halaman bersama** | G (termasuk hibah collab dan semua query notify/mail), H (simpan monoton, batas sumber daya, jaringan), I (render ketat, copy bilah sistem) (+ E2E restart collab dan api, klien Yjs mentah) | 0027 | Halaman dengan edit bersama, pencarian, mention | Backend Architect, Realtime Collaboration Engineer, DevOps Automator (compose/Caddy/jaringan), Frontend Developer, UI Designer, Security Architect |
| **3c Integrasi** | J (prinsipal, pemindai, larangan jalur pemohon), K (OpenAPI 3.0.3 + suite kontrak), L (webhook, `actor_kind`), M (impor Jira/Linear, `import_ref` Trello) (+ E2E) | 0028, 0029, 0030 | Token API, webhook, impor Jira/Linear, dokumentasi API | Backend Architect, API Platform Engineer, Application Security Engineer, Frontend Developer, API Tester |

**Perpindahan dari versi pertama:** CSP, token warna, komponen keadaan bersama, dan penyatuan label kategori masuk 3a (blok A) karena semua layar baru bergantung padanya. Kolom `project_events.actor_kind/actor_via` masuk 3c (0029). Pemberitahuan Go → collab untuk logout dan reset password (penghapusan hibah) masuk 3b; pencabutan token di titik yang sama masuk 3c.

**Ketergantungan dan aturan lane** (G64):
- 3b menaikkan protokol ke 4; perubahan api (tugas pertama blok G) dan web (tugas web pertama 3b) di-merge ke `feat/fase-3` dalam **satu** merge, tanpa E2E di antaranya. 3a tidak butuh protokol baru dan bisa dirilis di belakang protokol 3 bila pemilik ingin rilis per sub-plan.
- Tidak ada lane yang memigrasi DB persisten (dev `pm`, E2E bersama) ke nomor di atas migrasi yang belum di-merge. Test memakai DB sekali pakai (`testutil`). Setelah merge yang membawa migrasi bernomor lebih kecil daripada versi DB E2E, `make e2e-reset` men-drop DB E2E.
- 3c blok J (prinsipal) tidak bergantung pada 3a/3b dan boleh mulai paralel di lane sendiri; `pm_principal_project_ids` lalu dipasang ke query analitik (3a) dan pencarian halaman (3b) setelah keduanya di-merge, dan test pemindai G75 dijalankan atas seluruh `feat/fase-3`.
- 3c blok L memetakan `page.*` dan aturan Intake ke payload publik, jadi di-merge setelah 3b.
- Kriteria akhir §8 dinilai setelah ketiganya di-merge; Reality Checker Fase 3 menjalankan uji rollback ke image `feat/fase-2` di sana.

## Lampiran A. Penyelesaian review

Satu baris per temuan: id → bagian yang berubah / ruling. "Diterima" berarti diterapkan seperti yang direkomendasikan; selisihnya disebut.

**Builder check** (`fase-3-builder-check.md`; semua jawaban rekomendasi diterima controller)
- #1 `actor.type`/`via` → §5.0.2 (0029), §5.0.3, §5.9.7; G62.
- #2 token dan email pemohon → §5.8.3; G61 (digabung dengan Security M2, opsi lebih ketat), G31 revised.
- #3 event Intake, komentar sistem, badan komentar pemohon → §5.9.7; G43, G44 revised.
- #4 pengikatan tabel token → §5.8.2; G63.
- #5 isi revisi → §5.6.1 (state lama + aturan > 50%); G26 revised.
- #6 kenaikan protokol saat lane tumpang tindih → §5.0.3, §9; G64.
- #7 nomor migrasi dan lane paralel → §9; G64.
- #8 Trello `import_source` → §5.10.1; G65.
- #9 body CSV → §5.10.1; G66.
- #10 metrik velocity → §5.5; G12 revised.
- #11 copy reset password → §5.8.5 ("Mereset password mencabut semua token Anda.").
- #12 penghapusan baris token → §5.0.5, §5.8.1; G67 (30 hari, lebih ketat dari 90 sesuai Security L8).

**Backend Architect** (`fase-3-review-backend.md`)
- C1 simpan tidak monoton → §5.6.4, §5.6.7, §8 (varian restart api, test 409); G68.
- I1 banjir `page.updated` → §5.0.3, §5.6.4 langkah 9, §5.6.7 (`saved`); G69.
- I2 batas tsvector dan hitung ulang di bawah kunci → §5.6.1, §5.6.4; G70 (128 KiB, opsi lebih ketat dari 256 KiB sesuai Security M5).
- I3 query notify/mail → §5.6.1, §5.6.6, §5.0.4, §8.
- I4 definisi "Selesai", indeks 0026, riwayat impor → §5.5, §5.0.2, §5.10.1; G11, G46 revised.
- I5 ukuran `page_revisions` → §5.6.1 (tanpa `ydoc_state`, maks. 200), §5.0.6; G26 revised.
- I6 pemimpin webhook → §5.9.1, §5.9.3, §5.0.5, §8; G38 revised.
- I7 keadilan penjadwalan → §5.9.3, §8; G71.
- I8 restore, rollback, identitas pengiriman → §5.9.6, §5.8.1, §5.8.4, §5.9.5, §5.0.4; G45 revised, G72, G92.
- I9 OpenAPI 3.1 dan tempat test → §4.8, §5.11; G52 revised.
- m1 `NOT VALID` → §5.0.2, §5.6.1 (CHECK biasa).
- m2 indeks → §5.6.1 (`delete_batch`), §5.8.1 (`api_token_projects(project_id)`), `page_mention_log` tanpa indeks tambahan.
- m3 urutan argumen `pm_can_view_project` → §5.9.3 (pakai `projects.CanView`).
- m4 test EXPLAIN dua kasus + rencana generik → §5.8.4, §8.
- m5 `MultiPublisher` → §5.6.4, §5.9.3 (`recover` per anggota, `OnCommit`).
- m6 identitas `webhook.gap`, arti `pending` → §5.9.5, §5.9.8; G92.
- m7 waktu isi payload → §5.9.7.
- m8 impor: duplikat terhapus, batas komentar, Triage → §5.10.1, §5.10.3; G51 revised, G83.
- m9 token: `last_used_at` asinkron, alasan `RevokeAllForUser`, ukur dua query → §5.8.2, §5.8.4, §8.
- m10 urutan shutdown → §5.0.5.
- m11 jendela "web dulu" → §3, §5.0.4, §5.7.
- m12 volume WAL → §5.0.6, §8.
- m13 bentuk urutan halaman → §5.6.2 (`after_id`/`before_id` di POST dan PATCH).

**Security Architect** (`fase-3-review-security.md`)
- H1 XSS lewat Yjs mentah + tanpa CSP → §5.0.7, §5.6.8, §8; G74.
- H2 Go memercayai collab → §5.6.1 (`collab_grants`), §5.6.3, §5.6.4, §8; G73, G25 revised.
- H3 PII di payload webhook → §5.9.7, §8; G43, G44 revised. Opsi `include_requester_conversation` **ditolak** (G94). Butir "lampiran dari pemohon tanpa `file_name`" tidak berlaku karena pemohon tidak bisa mengunggah lampiran (desain 2 §5.6); dicatat di §5.9.7.
- M1 batas proyek token di setiap titik panggil → §5.8.4, §8; G75.
- M2 token sebagai relay email → §5.8.3; G61.
- M3 periksa ulang tanpa sesi → §5.6.4, §5.6.7, §8; G76.
- M4 DoS collab → §5.6.7; G77, G22 revised.
- M5 kegagalan simpan deterministik → §5.6.4, §5.6.7; G70, G78.
- M6 SSRF → §5.9.3, §5.9.4, §5.7 (subnet `backend`), §8; G41 revised.
- M7 token tanpa autentikasi ulang → §5.8.5; G32 revised.
- L1 ubah URL dan kepemilikan → §5.9.1, §5.9.8; G79, G59 revised.
- L2 tanda tangan dan rahasia → §5.9.2, §5.9.5, §5.9.8, §5.7 (README); G42 revised, G92.
- L3 `Authorization` "nilai apa pun", banjir lookup, batas agregat → §5.8.2; G80, G34 revised, G84.
- L4 peran admin pada prinsipal token, `/api/healthz` → §5.8.2; G80.
- L5 verifikasi token collab, awareness → §5.6.3, §5.6.7; G81.
- L6 spam mention → §5.6.6; G82.
- L7 impor: semaphore, `member_map`, komentar atas nama orang lain, PII pelapor → §5.10.1, §5.7 (README); G83. Formula CSV: informatif (Fase 3 tidak punya ekspor CSV); dicatat sebagai aturan untuk ekspor di masa depan: sel yang diawali `= + - @ \t \r` diberi prefiks `'`.
- L8 log, cache, retensi, pemindai rahasia, checksum → §5.8.1, §5.8.2, §5.8.5, §5.9.8, §7; G67.
- L9 jaringan collab → §5.7, §5.6.4; G85.
- L10 analitik `sv` dan panjang `filter` → §5.5; G84.
- Catatan G1 (syarat test a–c) → §5.8.4, §8; G1 revised. Catatan OpenAPI (placeholder di `curl`) → §5.8.5, §5.11.

**UI Designer** (`fase-3-review-ui.md`)
- I1 membuat task di tata letak baru → §5.1, §5.2–§5.4; G86.
- I2 toolbar per tata letak → §5.1, §5.3, §5.4.
- I3 keadaan gagal/kosong dan komponen bersama → §5.0.7, §5.2–§5.6.9, §5.8.5, §5.9.8; G90.
- I4 token warna → §5.0.7, §5.4, §5.5; G90.
- I5 Tab terkurung di grid → §5.2.
- I6 Alt+panah dan nama aksesibel bar → §5.4; G9 revised.
- I7 baki Kalender non-modal, Gantt di layar sentuh → §5.3, §5.4; G9 revised.
- I8 keadaan sambungan editor dan bentrok copy bilah sistem → §5.0.7, §5.6.9; G93.
- I9 halaman dihapus saat diedit → §5.6.9; G91.
- I10 kolom editor kosong di 1440 → §5.6.9.
- I11 rahasia reveal-once → §5.8.5, §5.9.8; G88.
- I12 prefiks dan token tidak aktif → §5.8.5.
- I13 mencoba ulang, ping, lanjutkan dari sekarang → §5.9.5, §5.9.8.
- I14 stepper impor dan keadaan belum pasti → §5.10.4; G89.
- M1 kata kunci palette → §5.1.
- M2 overlay `?` → §5.1, §5.4.
- M3 urutan tab → §5.6.9; G87.
- M4 tab Admin → §5.8.5.
- M5 Analitik pada api lama → §5.5, §5.6.9.
- M6 urut lewat header Tabel → §5.1, §5.2.
- M7 perubahan jarak jauh saat sel diedit → §5.2.
- M8 Tabel di HP → §5.2.
- M9 pengumuman seret Kalender → §5.3.
- M10 G6 tanpa pemberitahuan → §5.3 (snackbar + Urungkan).
- M11 aksesibilitas grid bulan → §5.3.
- M12 copy Gantt → §5.4.
- M13 label kartu dan kategori → §5.5, §5.0.7.
- M14 keadaan Analitik → §5.5.
- M15 tabel lintas proyek → §5.5.
- M16 copy dan alur kecil Halaman → §5.6.9.
- M17 inbox dan presence → §5.6.6, §5.6.9.
- M18 copy token → §5.8.5.
- M19 copy dan tata letak webhook → §5.9.8.
- M20 copy impor dan target sentuh → §5.10.4, §5.4, §5.5, §5.6.9, §5.11.

**Temuan yang ditolak:** hanya opsi opsional Security H3.2 (`include_requester_conversation`), karena opsi yang lebih ketat untuk data pribadi dipilih (G94). Butir Security H3.3 tidak ditolak tetapi tidak berlaku (lihat di atas).
