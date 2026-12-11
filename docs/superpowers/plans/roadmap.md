# Roadmap pm-app setelah Fase 1

Tanggal: 2026-12-11 · Disusun Claude atas wewenang pemilik proyek (`/kerjakan-semua`).
Sumber: dokumen desain `docs/superpowers/specs/2026-12-10-pm-app-design.md` (§6, §8, §9, §11), ledger Fase 1,
analisis read-only **Senior Project Manager** (celah dan cakupan) dan **Software Architect** (titik sambung, utang teknis, bentuk skema).

Urutan branch: `feat/fase-1` → `feat/fase-1-1` → `feat/fase-2` → `feat/fase-3`. Tiap fase bercabang dari fase sebelumnya.
Pemilik memilih mengerjakan semua fase sekarang, tanpa pilot di antara fase (menyimpang dari §12, disengaja).

## Posisi awal (akhir Fase 1)

| Area | Status |
|---|---|
| Auth, undangan, reset, sesi, peran | Selesai. Belum ada UI ganti peran dan daftar undangan tertunda |
| Proyek publik/privat, anggota, label | Selesai. `projects.archived_at` ada tetapi belum dipakai |
| Work item (tipe, prioritas, assignee, label, tenggat, isian Bug) | Selesai |
| Tanggal mulai, poin, sub-task, relasi, lampiran | Belum (`UPLOAD_DIR` sudah disiapkan, belum dipakai) |
| Kanban + List, drag and drop, input cepat | Selesai |
| Realtime + presence | Selesai (§11: 90 ms antar-browser) |
| Komentar, mention, aktivitas, inbox | Selesai |
| Alur pemohon | Selesai |
| Email notifikasi anggota | Sebagian: satu saklar on/off untuk semua jenis |
| Status | Set bawaan per proyek, logika memakai kategori. Belum bisa diubah |
| Impor Trello | Selesai (checklist dan lampiran tidak ikut) |
| Filter/pencarian papan, Ctrl+K, full-text, shortcut (baru `N`) | Belum |
| Cycles, Modules, Views, Intake, Pages, Analytics, impor Jira/Linear, API token, webhook | Belum |
| Hapus task | Selesai. Arsip belum |
| Deploy, backup | Selesai. Berjalan di https://pm.revdonz.dev (varian di belakang nginx host) |

Invarian yang wajib dijaga di semua fase (sudah diverifikasi Software Architect di kode):
- Event ditulis di transaksi yang sama (`events.Emit`, kunci baris `projects.event_seq`), dispatcher dibangunkan `db.OnCommit`.
- Semua penulisan `status_id` lewat `workflow` (`Move`, `MoveItemStatus` adalah satu-satunya `UPDATE … status_id`).
- Urutan kunci: proyek → item → konfirmasi. Tidak ada I/O (unggahan file, HTTP keluar) di dalam transaksi yang memegang kunci proyek.
- Visibilitas proyek privat berlaku di setiap endpoint, channel WS, presence, notifikasi, pencarian, analytics, token API, webhook, Pages.
- Klien lama harus mengabaikan tipe event yang tidak dikenal (sudah: `ProjectSync` tetap memajukan seq).

## Fase 1.1: pengerasan

Tujuan: papan bisa dipercaya penuh untuk pindah dari Trello, dan fondasi untuk Fase 2 dibereskan dulu.

Cakupan:
1. **Banner koneksi putus + liveness socket.** Diagnosis (PM, dengan bukti `file:line`):
   - banner berada di alur halaman sehingga mendorong papan setinggi layar ke bawah (scrollbar jendela muncul, scrollbar papan hilang dari layar);
   - tidak fixed di HP, jadi hilang saat menggulir;
   - tertutup panel task (dialog modal + `aria-hidden`);
   - berkedip di setiap putus singkat, dan muncul sebelum cek auth;
   - tidak muncul saat koneksi pertama macet (`connecting`) atau saat upgrade selalu ditolak;
   - tidak ada heartbeat klien dan listener `online`/`visibilitychange`, jadi koneksi mati setelah laptop tidur tetap dianggap tersambung;
   - test E2E hanya mengecek banner tidak ada, sehingga lolos juga saat socket belum tersambung.

   Perbaikan: banner fixed di paling atas (di atas dialog), muncul setelah ±1,5 detik (langsung kalau `navigator.onLine` false), juga saat `connecting` lebih dari 3 detik. Ditambah keadaan diagnostik setelah N kali upgrade gagal tanpa pernah terbuka, ping klien tiap 25 detik dengan putus paksa setelah 2 pong hilang, reconnect segera saat `online`/`visibilitychange`, status di-set setelah cek auth, atribut `data-socket` untuk test, dan cek upgrade `/ws` di `deploy/smoke.sh`.
2. **Utang fondasi (wajib sebelum Fase 2):**
   - deskripsi dipisah dari snapshot dan event item (DTO ringkas + `description_version`, deskripsi diambil di panel);
   - satu fungsi visibilitas SQL dipakai di semua query yang kini menyalin aturannya (6 tempat);
   - satu helper mutasi bersama (tx + `RequireWrite` + `OnCommit` + batas cmid) menggantikan 5 salinan;
   - aktivitas `created` mencatat status awal, ditambah tabel `item_status_history` yang ditulis `Move`/`Create` dan diisi dari aktivitas lama (backfill);
   - `status_name` dihapus dari DTO publik pemohon.
3. **Keamanan dan kebocoran data dari ledger:**
   - retensi baris outbox `failed` (token mentah);
   - cek ulang akses sebelum email notifikasi terkirim;
   - logout memutus WebSocket sesi itu;
   - throttle reset password per penerima;
   - batas panjang kunci rate limit;
   - deadline socket SMTP.
4. **Ganti peran user:** `PATCH /api/users/{id}` `{role}` khusus admin, dengan penjaga admin aktif terakhir (409 `last_admin`). Penjaga yang sama berlaku untuk nonaktifkan. Dropdown peran di Admin › Anggota.
5. **Preferensi email per jenis notifikasi** + UI di Pengaturan.
6. **Filter dan pencarian papan/List:** assignee (termasuk "Saya"), label, tipe, prioritas, teks (kunci/judul). Berjalan di klien, state di URL, memakai **format filter JSON v1** yang nanti disimpan oleh Views (Fase 2).
7. **Bug yang terlihat user / kehilangan data:**
   - navigasi back/forward membuang draf deskripsi;
   - catatan penyelesaian hilang saat PATCH sukses tetapi move gagal;
   - draf `RequesterSection` tidak dijaga;
   - nama pemohon tanpa email diam-diam dibuang;
   - drop di celah antar-kartu masuk ke akhir kolom;
   - menu pindah hanya muncul saat hover (tidak terlihat di tablet sentuh);
   - kartu hilang sesaat di kolom Done >50 (parked R1);
   - kursor paginasi notifikasi hanya `created_at`;
   - retry input cepat bisa membuat duplikat (perlu kunci idempoten);
   - tema "sistem" tidak mengikuti perubahan OS.

Yang **dibuang** dari ledger (test-only, nit, atau risiko kecil): celah test Task 2/6/7/14/15, kebocoran "seseorang mencoba" di presence, kebocoran keberadaan lewat 400/413/422 sebelum `RequireWrite`, panjang password dihitung byte, `ParseAddress` menerima domain tanpa titik, atribusi "Sistem", nama aktor konflik yang keliru, pesan A4 `keptText`, kasus `__proto__`/id ganda di impor Trello, digest pinning image, rootfs read-only, varian DSN placeholder, healthcheck Caddy, dan polesan UI minor lainnya.

**Selesai bila:**
- E2E banner lulus:
  - api dimatikan → banner muncul ≤ 2 detik, fixed, termasuk di lebar 390px setelah menggulir dan saat panel task terbuka;
  - hilang ≤ 2 detik setelah tersambung lagi;
  - tidak ada banner selama 20 kali pindah halaman/muat ulang;
  - `context.setOffline` terdeteksi ≤ 60 detik.
- Memfilter papan 1.200 kartu < 100 ms.
- E2E ganti peran dan preferensi email lulus.
- Ukuran snapshot papan 1.200 kartu turun nyata (target < 40% dari sebelumnya) dan papan tetap sinkron.
- `make test-api`, `make test-web`, `make e2e` hijau. Reality Checker menyatakan papan siap menggantikan Trello.

## Fase 2: fitur kerja tim

Cakupan (urutan kasar; migrasi dinomori di tiap brief):
1. **Status kustom per proyek** (BE lalu FE): CRUD, urutan, hapus dengan status tujuan (lewat `workflow`, bukan UPDATE massal), event `status.*`. Invarian: minimal satu status untuk tiap kategori `unstarted`, `started`, `awaiting_confirmation`, `done`, `cancelled`. Kategori tidak bisa diubah selama status berisi item. Status Menunggu Konfirmasi tidak bisa dihapus selama ada konfirmasi berjalan.
2. **Isian item baru:** `start_date`, `estimate_points`, `parent_id` (sub-task), tabel relasi (`blocks`, `duplicate_of`, `relates_to`; "diblokir oleh" adalah kebalikan `blocks`). Ditambah DTO, event, aktivitas, dan UI panel: daftar sub-task dengan input cepat sendiri, pemilih relasi.
3. **Lampiran:**
   - antarmuka `storage.Store` di atas `UPLOAD_DIR`;
   - unggahan di-stream ke kunci acak tanpa transaksi terbuka, lalu transaksi singkat untuk mencatatnya;
   - batas per file dan tipe yang di-sniff;
   - disajikan dengan `Content-Disposition: attachment`, `nosniff`, dan `CSP: sandbox`;
   - job pembersih blob yatim;
   - tidak pernah tampil di halaman pemohon.

   UI: drop/tempel, daftar, hapus, pratinjau gambar raster.
4. **Arsip** item (dan proyek): `archived_at`, keluar dari snapshot dan papan, halaman arsip + pulihkan.
5. **Pencarian full-text:** `tsvector` + GIN untuk judul, kunci, `description_text`, dan komentar. `/api/search` dengan filter visibilitas **di dalam `WHERE` SQL**.
6. **Command palette Ctrl+K** (cari, navigasi, perintah), shortcut keyboard, dan overlay bantuan `?`.
7. **Cycles + burndown:** tabel `cycles`, `work_items.cycle_id`, `item_scope_history`, burndown per hari WIB dari riwayat status.
8. **Modules:** banyak-ke-banyak, dengan progres.
9. **Views tersimpan:** format filter JSON v1 dari Fase 1.1; view pribadi atau bersama.
10. **Intake:** `work_items.intake_state` (pending/accepted/declined/snoozed). Disaring keluar dari papan, pencarian bawaan, cycles, dan analytics. Halaman triase: terima, tolak, tandai duplikat.
11. **E2E** semua alur utama (Test Automation Engineer).

**Selesai bila:**
- Satu sprint 2 minggu bisa dijalankan di aplikasi dengan data uji, dan burndown cocok dengan hitungan manual (test).
- Pencarian (Ctrl+K) < 300 ms di 10.000 item.
- Test membuktikan pencarian dan palette tidak pernah mengembalikan item proyek privat ke non-anggota.
- E2E pemohon tetap lulus setelah status ditambah, diubah nama, diurutkan ulang, dan dihapus.
- Lampiran tersaji dengan `attachment` dan `nosniff` (test).
- Semua entitas baru sinkron antar-browser < 1 detik.
- Semua suite hijau. Reality Checker lulus.

## Fase 3: perencanaan dan dokumentasi

Cakupan:
1. **Tampilan Spreadsheet** (grid tervirtualisasi, edit langsung, 1.200 baris).
2. **Tampilan Kalender** (geser untuk mengubah tanggal).
3. **Gantt** (bar tanggal mulai–tenggat, dependensi "memblokir").
4. **Analytics:** agregat per kategori, assignee, label; dibuat vs selesai; velocity. Semuanya disaring visibilitas.
5. **Pages dengan edit bersama:**
   - container `collab` (Hocuspocus/Yjs);
   - Go menerbitkan token HMAC berumur ±60 detik;
   - collab memuat dan menyimpan **hanya lewat endpoint internal Go** di jaringan privat. Go menulis `pages` (state Yjs, JSON ProseMirror, teks untuk pencarian) dan event `page.updated` dalam satu transaksi;
   - koneksi dicabut saat keanggotaan berubah;
   - `notifications` dibuat bisa menunjuk page (target generik).
6. **Impor Jira dan Linear** dari file CSV ekspor, memakai pola dan batas importer Trello.
7. **Token API pribadi:**
   - disimpan sebagai hash, dengan scope read/write dan opsional per proyek, serta `last_used_at` dan revoke;
   - `Authorization: Bearer pm_…`. Cek Origin dilewati **hanya** untuk request yang diautentikasi token (cookie diabaikan), tidak pernah campuran;
   - endpoint admin tidak tersedia lewat token;
   - prasyarat: middleware principal terpusat.
8. **Webhook:**
   - kursor tahan lama per webhook;
   - prune event menghormati kursor (dengan batas, lalu keadaan "gap");
   - skema payload publik berversi (tanpa email pemohon, tanpa aktivitas internal);
   - tanda tangan HMAC, retry, penjaga SSRF;
   - akses pemilik dicek ulang;
   - `after-restore` mereset kursor.
9. **Dokumentasi OpenAPI** untuk API publik.

**Selesai bila:**
- Dua browser mengedit Page bersama tanpa karakter hilang setelah `collab` di-restart.
- Pencarian menemukan isi Pages.
- Non-anggota mendapat 403 di semua jalur: Pages, token API, payload webhook.
- Webhook terkirim ≤ 5 detik dengan tanda tangan valid dan dicoba ulang setelah 500.
- Contoh CSV Jira dan Linear berhasil diimpor.
- Semua suite hijau. Reality Checker lulus.

## Keputusan produk yang diambil Claude atas nama pemilik

Format: Ruling: keputusan — alasan — risikonya kalau salah.

- Ruling: default email notifikasi per jenis = **nyala** untuk di-assign, di-mention, balasan pemohon; **mati** untuk komentar di task yang diikuti dan perubahan status. Migrasi: user yang saklar lamanya mati tetap mati untuk semua jenis. — Email yang terlalu ramai membuat semua email diabaikan; tiga jenis itu yang menuntut tindakan. — Ada yang melewatkan perubahan status lewat email (masih terlihat realtime di inbox; bisa dinyalakan per orang).
- Ruling: filter papan = assignee (termasuk "Saya" dan "Tanpa assignee"), label, tipe, prioritas, teks di kunci/judul; dikombinasikan AND, nilai dalam satu isian OR. — Mencakup pertanyaan sehari-hari ("bug saya yang tinggi"). Format JSON v1 dipakai ulang oleh Views. — Isian lain (tenggat, pemohon) menunggu Views di Fase 2.
- Ruling: ganti peran hanya oleh admin; admin aktif terakhir tidak bisa diturunkan atau dinonaktifkan (409 `last_admin`). — Sesuai §7 (admin mengelola anggota) dan mencegah aplikasi tanpa admin. — Tidak ada.
- Ruling: deskripsi dipisah dari snapshot di Fase 1.1, bukan nanti. — Papan 1.200 kartu sudah berat. Sub-task, relasi, dan lampiran akan memperbesarnya. — Panel task butuh satu request tambahan saat dibuka (diberi cache).
- Ruling: mengubah status proyek (tambah, ubah nama, urutkan, hapus) hanya admin; cycles, modules, dan view bersama bisa dikelola semua anggota yang punya akses tulis. — Status memengaruhi alur pemohon dan semua anggota proyek. Cycles dan modules adalah pekerjaan tim sehari-hari. — Tim kecil mungkin ingin member mengubah status; bisa dibuka nanti dengan satu cek izin.
- Ruling: sub-task satu tingkat (sub-task tidak punya sub-task), dalam proyek yang sama. — Cukup untuk memecah pekerjaan; pohon dalam mempersulit papan, burndown, dan izin. — Kalau tim butuh bertingkat, perlu perubahan UI (skema `parent_id` sudah mendukung).
- Ruling: relasi hanya antar-task di proyek yang sama. — Relasi lintas proyek butuh dua kunci proyek dan bisa membocorkan task proyek privat. — Relasi lintas proyek ditulis di deskripsi saja.
- Ruling: lampiran maks. **20 MB per file**, tanpa kuota per proyek, pratinjau inline hanya untuk PNG/JPEG/GIF/WebP hasil sniff (bukan SVG). — Sama dengan batas impor Trello dan muat di batas nginx 25 MB. — Disk VM tinggal ±37 GB; kuota bisa ditambah kalau perlu.
- Ruling: arsip manual dulu, ditambah pengaturan proyek "arsipkan otomatis Done/Dibatalkan setelah N hari" yang **mati secara bawaan**. — Pengguna Trello terbiasa kartu Done tetap terlihat; kolom Done sudah dibatasi 50 di tampilan. — Papan besar tetap berat kalau tidak ada yang menyalakannya.
- Ruling: Intake disimpan sebagai `intake_state` di `work_items`, bukan tabel terpisah. — Komentar, pemohon, dan lampiran dipakai ulang tanpa duplikasi. — Setiap query papan, pencarian, dan analytics wajib menyaring intake (dijaga test).
- Ruling: impor Jira/Linear lewat file CSV ekspor, bukan API. — Tanpa menyimpan kredensial pihak ketiga; sama dengan pola Trello. — Lampiran dan riwayat lengkap tidak ikut.
- Ruling: konfigurasi teks pencarian = `simple` untuk judul dan kunci (istilah kode tetap utuh), ditambah trigram untuk judul. Stemming bahasa Indonesia hanya dipakai kalau konfigurasi `indonesian` terbukti ada di Postgres 17 image yang dipakai. — Judul berisi campuran istilah Inggris dan kode. — Kata berimbuhan di deskripsi kurang cocok tanpa stemming.
- Ruling: pratinjau dan burndown memakai hari WIB (Asia/Jakarta). — Sesuai §4. — Tidak ada.

## Hal yang tetap harus dikerjakan pemilik

- Push dan merge branch (Claude tidak pernah push/merge di run ini).
- Isi SMTP sungguhan di `~/doni/pm-app-deploy/.env`, uji email ke Gmail (SPF/DKIM).
- Admin kedua, cron backup + salinan off-site, latihan restore (README "Sebelum go-live").
- Update instance produksi ke versi fase baru (perintah di `deploy/README.md`, wajib dengan kedua file compose).
