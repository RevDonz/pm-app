# Desain Fase 2: fitur kerja tim pm-app

Tanggal: 2026-12-11 · Status: disetujui di depan oleh pemilik (`/kerjakan-semua`, mode otonom). Keputusan yang menggantikan pertanyaan ke pemilik ditandai **Ruling** (keputusan — alasan — risikonya kalau salah).
Dokumen induk: `docs/superpowers/specs/2026-12-10-pm-app-design.md` (selanjutnya "spec"). Cakupan: `docs/superpowers/plans/roadmap.md` bagian Fase 2. Fondasi: `docs/superpowers/specs/2026-12-11-fase-1-1-design.md` (selanjutnya "desain 1.1").
Disusun oleh Software Architect dari kode di `feat/fase-1-1` (backend 1.1 selesai, migrasi terakhir `0011`). Bagian web 1.1 (`web/src/lib/filter.ts`, `web/src/lib/protocol.ts`, bilah sistem) masih di branch `feat/fase-1-1-fe*`; Fase 2 web dimulai setelah semuanya di-merge ke `feat/fase-1-1`.

## Riwayat review

Draf pertama direview oleh tiga agen. **Semua temuan diterima** dan diputuskan controller (`.superpowers/fase-2-design-rulings.md`), lalu dimasukkan ke bagian yang sesuai di dokumen ini:
- **Builder check (Senior Project Manager), B1–B4.** Intake di luar arsip, `unarchived_at`, sub-task terbuka menahan arsip, sumber cakupan `intake_accept`.
- **UI Designer, C1–C2, I1–I9, dan temuan minor.** Tata letak header proyek, split view Intake, istilah "Daftar", shortcut, palette, urutan panel, panel arsip, grafik burndown, copy, view tersimpan, lampiran di HP.
- **Backend Architect, C1, I1–I6, M1–M7.** Migrate yang toleran terhadap DB yang lebih baru, operasi massal, respons dan versi arsip/intake, gerbang khusus aktor anggota, bentuk `pm_visible_project_ids`, tanggal WIB di Go, dan konsistensi kecil.
  - Backend C1 **dikirim di Fase 1.1 sebagai Task 15**: `db.Migrate` menerima DB yang tidak dirty tetapi lebih baru daripada migrasi yang tertanam, memberi peringatan, lalu lanjut (dengan test). Ini prasyarat untuk semua klaim rollback di §3, §5.0.6, dan §8.

Pemeriksaan controller (container dev `postgres:17-alpine`): konfigurasi `indonesian` berfungsi, `pg_trgm` 1.6 dan `unaccent` 1.1 tersedia (§5.10).

## 1. Maksud dan alasan

Fase 1 dan 1.1 membuat papan bisa menggantikan Trello. Fase 2 membuat pm-app bisa dipakai untuk **merencanakan** pekerjaan tim, bukan hanya mencatatnya: sprint dengan burndown, pengelompokan per fitur, filter yang disimpan, antrean saring, dan pencarian di semua proyek (spec §6.1, §9).

Tiga hal membuat fase ini lebih berisiko daripada kelihatannya:

1. **Status menjadi data milik pengguna** (spec §6.2: "mulai fase 2 status bisa diubah"). Alur pemohon, kolom kanban, burndown, dan analytics membaca kategori. Mengubah, mengurutkan, atau menghapus status tidak boleh merusak alur pemohon dan tidak boleh menulis `status_id` di luar `workflow`.
2. **Item tidak lagi selalu ada di papan.** Item yang diarsipkan dan item intake tetap ada di `work_items`, tetapi tidak boleh muncul di papan, pencarian bawaan, siklus, atau analytics. Kebocoran di satu query terlihat langsung oleh tim.
3. **Banyak jalur baca baru lintas proyek** (pencarian, palette, lookup tautan). Aturan proyek privat wajib berlaku di `WHERE` SQL, dan fungsi visibilitas skalar dari 1.1 (`pm_can_view_project`) ternyata **tidak di-inline** oleh planner (subquery `EXISTS` di dalam fungsi SQL skalar), sehingga tidak boleh dipakai per baris di query banyak baris.

Aplikasi sudah berjalan di produksi dan di-update bergulir. Semua perubahan bentuk data harus aman untuk tab lama dan untuk rollback image api.

## 2. Sasaran, bukan sasaran, anti-sasaran

**Sasaran**
- Admin bisa menambah, mengganti nama dan warna, mengurutkan, serta menghapus status per proyek. Alur pemohon tetap berjalan (E2E pemohon lulus setelah semua operasi itu).
- Work item punya tanggal mulai, estimasi poin, sub-task satu tingkat, relasi (memblokir/diblokir oleh, duplikat, terkait), dan lampiran.
- Task Done/Dibatalkan bisa diarsipkan dan dipulihkan, manual atau otomatis per proyek. Proyek juga bisa diarsipkan.
- Pencarian full-text di semua proyek yang boleh dilihat. Ctrl+K menemukan task di 10.000 item dalam < 300 ms. Shortcut keyboard dan bantuan `?` tersedia.
- Siklus (sprint) dengan burndown per hari WIB yang cocok dengan hitungan manual. Modul dengan progres.
- Filter tersimpan (Views) pribadi dan bersama, memakai format filter v1 dari 1.1 yang diperluas tanpa mengubah arti v1.
- Intake: permintaan dicatat di antrean terpisah, lalu diterima, ditolak, ditandai duplikat, atau ditunda.
- Semua entitas baru tersinkron antar-browser < 1 detik.

**Bukan sasaran**
- Tampilan Spreadsheet/Kalender/Gantt, analytics, Pages, API token, webhook (Fase 3). Fase 2 hanya menyiapkan datanya: `start_date`, relasi `blocks`, riwayat status dan cakupan, evaluator filter Go.
- Sub-task bertingkat, relasi lintas proyek, kuota lampiran per proyek (roadmap Ruling).
- Formulir intake publik (spec §6.3: intake hanya diisi anggota tim).
- Gambar inline di deskripsi/komentar (lampiran hanya di level task, lihat §5.6).
- Lebih dari satu instance api.

**Anti-sasaran**
- Item intake atau item arsip **muncul di papan, pencarian bawaan, atau siklus**, termasuk di tab lama.
- Pencarian, palette, lookup tautan, atau cuplikan komentar mengembalikan apa pun dari proyek privat ke non-anggota.
- Menghapus atau mengubah status membuat pemohon menerima email yang salah, tombol konfirmasi mati, atau task "hilang" dari papan.
- Lampiran yang bisa menjalankan skrip di origin aplikasi, atau lampiran yang terlihat di halaman pemohon (`/r/...`).
- Burndown yang berubah ke belakang karena task dipindah setelah siklus berakhir.
- Palette atau shortcut yang terpicu saat sedang mengetik.

## 3. Batasan

Semua batasan Fase 1 dan 1.1 tetap berlaku (Global Constraints di `docs/superpowers/plans/2026-12-11-fase-1-1.md`, invarian di roadmap). Yang paling sering tersentuh di fase ini:

- **Satu pintu status.** Semua penulisan `work_items.status_id` lewat paket `workflow` (`MoveItemStatus` tetap satu-satunya `UPDATE … status_id` untuk item hidup). Hapus status, terima/tolak intake, dan bulk apa pun memanggil fungsi `workflow`, bukan `UPDATE` massal.
- **Urutan kunci:** proyek → status (operasi status) → item (urut id bila banyak) → konfirmasi. Endpoint status membaca ulang baris status setelah kunci proyek diambil. Tidak ada I/O file atau HTTP keluar di dalam transaksi yang memegang kunci proyek (penting untuk lampiran).
- **Event di transaksi yang sama** (`events.Emit`), dispatcher dibangunkan lewat `db.OnCommit` (`mutation.Runner`).
- **Visibilitas di SQL:**
  - Query banyak baris (pencarian, lookup, daftar notifikasi, bulk, nanti analytics) memakai fungsi baru `pm_visible_project_ids`, set-returning, dengan bentuk persis berikut:

    ```sql
    CREATE FUNCTION pm_visible_project_ids(p_user_id uuid) RETURNS TABLE (project_id uuid)
    LANGUAGE sql STABLE AS $$
        SELECT p.id FROM projects p
        WHERE NOT p.is_private
           OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = p_user_id)
    $$;
    ```

    Body berupa string `SELECT` tunggal, tanpa STRICT, SECURITY DEFINER, SET, atau `BEGIN ATOMIC`, sehingga planner meng-inline-nya. Aturannya sama persis dengan `pm_can_view_project`: tanpa bypass admin, tanpa cek nonaktif.
  - Fungsi ini hanya dipanggil di FROM/JOIN (`JOIN pm_visible_project_ids($1) v ON v.project_id = w.project_id`) atau `IN (SELECT v.project_id FROM pm_visible_project_ids($1) v)`. Tidak pernah dipanggil di daftar SELECT atau sebagai skalar.
  - `pm_can_view_project` hanya untuk cek satu proyek (`RequireWrite`, `CanView`, `FilterProjectViewers` atas daftar user kecil, worker email).
  - Test EXPLAIN memastikan rencana query pencarian tidak memuat `Function Scan` maupun `ProjectSet`, dan memuat `project_members`.
- **Tanggal WIB dihitung di Go**, tidak pernah dengan `current_date` di SQL (zona waktu sesi DB adalah UTC). Ini berlaku untuk "hari ini", unsnooze, overdue, arsip otomatis, dan burndown. Nilai `at` di tabel riwayat adalah `now()` awal transaksi, dicatat di doc comment.
- **Update bergulir:** api dulu, lalu web. Tab lama tetap terbuka. Rollback api ke image Fase 1.1 **tanpa** menjalankan `down` harus tetap berjalan.
  - Ini bergantung pada **Fase 1.1 Task 15**: image 1.1 harus bisa start pada DB yang migrasinya lebih baru. Tanpa Task 15, golang-migrate gagal dengan "no migration found for version N" dan api terus restart.
  - Rollback ke image Fase 1 (sebelum 1.1) **tidak didukung** dan butuh restore backup. Dicatat di README.
  - Selain itu:
    - semua migrasi Fase 2 bersifat menambah (kolom nullable atau ber-default, tabel baru, index, CHECK pada kolom baru);
    - tidak ada kolom lama yang dihapus atau diganti nama;
    - CHECK lintas kolom lama dan baru (misalnya `start_date <= due_date`) hanya divalidasi di Go, supaya image lama tidak menabrak CHECK yang tidak ia kenal;
    - migrasi tidak pernah gagal karena data (ia memperbaiki datanya sendiri, lihat 0014), karena DB yang dirty akan membuat image lama maupun baru tidak bisa start.

    sqlc sudah memperluas `SELECT *` menjadi daftar kolom eksplisit saat codegen, jadi image lama tidak terganggu oleh kolom baru.
- **Urutan rollback:** web dulu, lalu api (kebalikan urutan update). Dicatat di `deploy/README.md`.
- `httpx.DecodeJSON` menolak field yang tidak dikenal. Field request baru hanya dikirim web Fase 2.
- Migrasi Fase 2 bernomor `0012`–`0022` (§5.0.2). Tiap migrasi membawa backfill-nya dan `down` yang berfungsi. `TestMigrateUpDownUp` tetap hijau.
- **Bahasa UI:** sapaan "Anda", istilah status tetap dari spec, emoji hanya untuk tipe dan kolom (spec §6.5). Ikon fitur baru memakai lucide monokrom (`Paperclip`, `ListTree`, `Ban`, `Archive`, `Inbox`, `RefreshCw`, `Boxes`).
- **HP (< 768 px):** target sentuh ≥ 44 px, dialog sekunder memakai `Dialog variant="sheet"`, bilah sistem 1.1 di bawah layar (`--sysbar-h`) tidak boleh menutup footer sheet.

## 4. Pendekatan yang dipertimbangkan

### 4.1 Item yang tidak ada di papan (arsip, intake) dan tab lama
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | **Routing event berdasarkan "ada di papan atau tidak".** Item keluar dari papan (diarsipkan) → `item.deleted` dengan `payload.reason = "archived"`. Item masuk papan (dipulihkan, intake diterima) → `item.created`. Perubahan pada item yang tidak di papan → `intake.*`, yang diabaikan tab lama. | Tab lama dan baru sama-sama benar tanpa memahami fitur baru. Satu helper menentukan tipe event. | Satu fungsi emit di `items` harus tahu keadaan sebelum dan sesudah. |
| B | Selalu `item.updated` dengan `archived_at` atau `intake_state`, lalu klien menyaring. | Sederhana di server. | Tab lama menampilkan item arsip dan intake di papan, melanggar anti-sasaran. |
| C | Tabel terpisah untuk intake dan arsip. | Query papan tidak perlu menyaring. | Komentar, pemohon, lampiran, dan riwayat diduplikasi. Bertentangan dengan Ruling roadmap (`intake_state` di `work_items`). |

### 4.2 Hapus status yang berisi task
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | Status tujuan wajib berkategori sama, **atau** keduanya kategori terbuka (`backlog`, `unstarted`, `started`, `review`). Pemindahan per item lewat `workflow.ReassignStatus` (riwayat, aktivitas, event per item). | Tidak ada efek alur pemohon (aturan 1–6 hanya bereaksi pada `awaiting_confirmation`/`done`/`cancelled`). Burndown tidak berubah, karena "sisa" tetap sisa. | Admin yang ingin memindah isi kolom Done ke In Progress harus menyeret task dulu. |
| B | Tujuan bebas, setiap item lewat `Move` penuh (aturan anggota). | Fleksibel. | Hapus status bisa memicu ratusan email pemohon atau redirect ke Menunggu Konfirmasi tanpa disadari. |
| C | `UPDATE … SET status_id` massal. | Cepat. | Melanggar satu pintu status dan tidak menulis riwayat. Ditolak roadmap. |

### 4.3 Pencarian
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | Kolom `tsvector` GENERATED STORED + GIN di `work_items` dan `comments`, trigram (`pg_trgm`) untuk judul, kunci `BIL-142` dicari langsung lewat `(project key, number)`. Visibilitas lewat `pm_visible_project_ids` di `WHERE`. | Satu query SQL, indeks terjaga otomatis (tanpa trigger), aman untuk image lama. | Menambah kolom generated berarti tulis ulang tabel sekali (±10 ribu baris, hitungan detik). |
| B | Kolom diisi trigger. | Bisa ganti konfigurasi tanpa tulis ulang. | Trigger tambahan dan lebih mudah lupa. |
| C | Mesin pencari terpisah (Meilisearch dan sejenisnya). | Relevansi lebih baik. | Container baru, sinkronisasi, dan visibilitas di luar SQL. Melanggar "visibilitas di `WHERE`". |

### 4.4 Sumber burndown
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | Status dibaca dari `item_status_history` (1.1). **Cakupan** (anggota siklus, poin, terhapus) dicatat di tabel baru `item_scope_history`. Burndown dihitung saat diminta, per hari WIB. | Masa lalu tidak berubah. Bisa diuji dengan data buatan. Tanpa job. | Dua tabel riwayat harus ditulis di setiap jalur yang mengubah `cycle_id`, poin, atau menghapus item. |
| B | Snapshot harian oleh job. | Query baca murah. | Hari ketika api mati hilang. Tidak bisa dihitung ulang. Zona waktu dikunci di job. |

### 4.5 View pribadi dan bersama
| # | Pendekatan | Untung | Rugi |
|---|---|---|---|
| **A (dipilih)** | Satu tabel `saved_views` dengan `scope`. View bersama masuk snapshot dan event proyek. View pribadi lewat REST, ditambah frame user `views_changed`. | View pribadi tidak pernah masuk `project_events`, jadi tidak bocor ke anggota lain atau webhook Fase 3. | Dua jalur sinkron. |
| B | Semua view lewat event proyek, disaring per user di klien. | Satu jalur. | Nama dan filter view pribadi terkirim ke semua anggota. |

### 4.6 Versi protokol
Satu pendekatan yang masuk akal: **`events.ProtocolVersion` naik ke 3** di rilis Fase 2 (web `PROTOCOL_VERSION = 3` di rilis web yang sama). Gerbang 1.1 menampilkan "Versi baru pm-app sudah tersedia…" di tab lama, sementara routing event (§4.1) membuat tab lama tetap benar untuk item yang muncul dan hilang. Menaikkan versi per fitur ditolak karena pemilik men-deploy per fase.

## 5. Desain

### 5.0 Fondasi lintas fitur

#### 5.0.1 Urutan dan ketergantungan

| Blok | Isi | Bergantung pada | Migrasi |
|---|---|---|---|
| A | Fondasi: `pm_visible_project_ids`, query item ramping, helper routing event, protokol 3, sinkronisasi `email_notifications` | merge web 1.1, Fase 1.1 Task 15 | 0012, 0013 |
| B | Status kustom | A | 0014 |
| C | Tanggal mulai, poin, sub-task, relasi | A | 0015 |
| D | Arsip (item + proyek) | A | 0016 |
| E | Intake | A, D (routing yang sama) | 0017 |
| F | Siklus + burndown | C (poin), E (intake dikecualikan) | 0018 |
| G | Modul | A | 0019 |
| H | View tersimpan + format filter diperluas + evaluator Go | B, C, F, G | 0020 |
| I | Lampiran | A (bisa paralel dengan B–H) | 0021 |
| J | Pencarian full-text + lookup | D, E | 0022 |
| K | Palette Ctrl+K, shortcut, bantuan `?` | J, H | – |
| L | E2E menyeluruh, uji beban, uji rollback, Reality Checker | semua | – |

Tiap blok BE lalu FE. Nomor migrasi tetap seperti di atas, walaupun blok I dikerjakan paralel. Kalau urutan merge berbeda, nomor tidak diubah: golang-migrate menjalankan menurut nomor, dan setiap migrasi hanya bergantung pada nomor di bawahnya.

#### 5.0.2 Rencana migrasi

| No. | Nama | Isi |
|---|---|---|
| 0012 | `visible_projects_fn` | `pm_visible_project_ids(uuid)` (§3). |
| 0013 | `email_notifications_sync` | Trigger `users_email_notifications_sync` (BEFORE INSERT OR UPDATE OF `email_notify_kinds`) mengisi `email_notifications = cardinality(email_notify_kinds) > 0`. |
| 0014 | `custom_statuses` | Nama status ganda dirapikan **di dalam migrasi**: kemunculan kedua dan seterusnya diberi akhiran " 2", " 3", dan seterusnya, tanpa `RAISE`. Setelah itu dibuat index unik `statuses (project_id, lower(name))`. CHECK `item_status_history.source` ditambah `'reassign'`. |
| 0015 | `item_fields` | `work_items.start_date date`, `estimate_points smallint CHECK (estimate_points BETWEEN 0 AND 100)`, `parent_id uuid REFERENCES work_items(id)`, CHECK `parent_id <> id`. Index `(parent_id) WHERE parent_id IS NOT NULL`. Tabel `item_relations`. |
| 0016 | `archive` | `work_items.archived_at timestamptz`, `work_items.unarchived_at timestamptz` (§5.3), `projects.auto_archive_days smallint CHECK (auto_archive_days IN (7,14,30,60,90))`. |
| 0017 | `intake` | `work_items.intake_state text CHECK (intake_state IN ('pending','snoozed','declined','accepted'))`, `intake_snoozed_until date`. Index parsial `(project_id) WHERE intake_state IN ('pending','snoozed')`. Index papan baru `work_items_live_idx (project_id, sort_key, id) WHERE deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted')`. |
| 0018 | `cycles` | Tabel `cycles`, `work_items.cycle_id uuid REFERENCES cycles(id)`, tabel `item_scope_history` (sumber termasuk `'intake_accept'`). |
| 0019 | `modules` | Tabel `modules`, `work_item_modules`. |
| 0020 | `saved_views` | Tabel `saved_views` dengan index unik parsial terpisah untuk view pribadi (`WHERE scope='personal'`) dan view bersama (`WHERE scope='shared'`). |
| 0021 | `attachments` | Tabel `attachments` dan `deleted_attachments` (§5.6). |
| 0022 | `search` | `CREATE EXTENSION IF NOT EXISTS pg_trgm`. `work_items.search_vec` dan `comments.search_vec` (GENERATED STORED), index GIN, dan index trigram `work_items (title gin_trgm_ops)`. |
| Fase 3, migrasi pertama | `drop_email_notifications` | Hapus trigger, fungsi, dan kolom `users.email_notifications`. `down`: kolom kembali `NOT NULL DEFAULT true`, backfill dari kinds, trigger dibuat lagi. |

**Ruling (penghapusan `users.email_notifications`, butir b):**
- **Fase 2** menghapus semua referensi kode ke kolom itu: query `auth.sql`/`members.sql`, `members/invites.go`, `members/users.go`, `auth/session.go`, `auth/handlers.go`. JSON `email_notifications` di DTO user tetap dihitung dari `len(email_notify_kinds) > 0`, dan alias PATCH tetap diterima untuk bundle web lama.
- Trigger 0013 menjaga kolom tetap benar.
- **Fase 3** menghapus kolom fisiknya.

Alasan: pemilik men-deploy per fase. Kalau kolom dihapus di Fase 2, rollback ke image 1.1 (yang membaca kolom ini saat login) langsung gagal. Dengan dua langkah, setiap rollback satu fase tetap berjalan.

Risikonya kalau salah: satu rilis lagi dengan kolom mati yang dijaga trigger. Biayanya nyaris nol.

#### 5.0.3 Query item ramping (butir c)
- `ListProjectItems` dan `GetItem` (dipanggil `items.Load` setelah **setiap** mutasi) berhenti memakai `SELECT *`. Keduanya memakai daftar kolom eksplisit **tanpa `description` dan tanpa `description_text`**, ditambah `(description_text <> '') AS has_description`. `assemble` menerima tipe baris ramping internal, bukan `dbq.WorkItem`.
- `ListProjectItems` hanya mengembalikan item **di papan**: `deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted')`. Kondisi ini dipakai juga oleh index `work_items_live_idx`. Ekspresinya didefinisikan sekali sebagai komentar di `items.sql` dan dicek test.
- `GetItem` tetap mengembalikan item arsip dan intake (untuk panel, lookup, intake), tetapi tidak item terhapus.
- `LockItem` (lengkap) hanya dipakai `applyPatch`, karena perlu membandingkan deskripsi, dan juga memakai daftar kolom eksplisit (bukan `SELECT *`). `workflow.lockItem` memakai `LockItemLean` baru.
- Test: konstanta SQL hasil sqlc untuk `ListProjectItems`/`GetItem`/`LockItemLean` tidak memuat kolom `description`.

#### 5.0.4 DTO item dan snapshot
**DTO item ringkas** mendapat field tambahan (semuanya baru, jadi tab lama mengabaikannya):

| Field | Tipe | Catatan |
|---|---|---|
| `start_date` | `string\|null` | `YYYY-MM-DD` |
| `estimate_points` | `number\|null` | 0–100 |
| `parent_id` | `string\|null` | |
| `cycle_id` | `string\|null` | |
| `module_ids` | `string[]` | diisi batch seperti `label_ids` |
| `attachment_count` | `number` | dihitung di `assemble` (satu query batch) |
| `intake_state` | `string\|null` | `null` untuk item biasa |
| `intake_snoozed_until` | `string\|null` | |
| `archived_at` | `string\|null` | hanya non-null di lookup dan halaman arsip |

`FullDTO` tidak berubah selain mewarisi field di atas.

**Snapshot** (`projects.Snapshot`) mendapat field tambahan:
- `cycles` (semua siklus proyek);
- `modules`;
- `views` (**hanya** view bersama);
- `relations` (relasi yang kedua itemnya belum terhapus);
- `intake` (DTO item dengan `intake_state` `pending`/`snoozed`);
- `project.archived_at` dan `project.auto_archive_days`.

Item arsip dan item yang ditolak tidak ikut snapshot. Semua diambil dalam transaksi REPEATABLE READ yang sama, jadi bebas celah.

#### 5.0.5 Routing event item (§4.1)
`items.EmitItem` diganti `items.EmitItemChange(ctx, tx, before *DTO, after DTO, actor, cmid)`. Ini satu-satunya jalan menulis event item. "Di papan" berarti tidak terhapus, tidak diarsipkan, dan `intake_state` null atau `accepted`.

| Sebelum | Sesudah | Event | Payload |
|---|---|---|---|
| (baru) | di papan | `item.created` | DTO ringkas |
| (baru) | intake | `intake.created` | DTO ringkas |
| di papan | di papan | `item.updated` | DTO ringkas |
| di luar papan | di papan (pulihkan, terima intake) | `item.created` | DTO ringkas |
| di papan | diarsipkan | `item.deleted` | `{"id","reason":"archived"}` |
| intake | intake | `intake.updated` | DTO ringkas |
| diarsipkan | diarsipkan | (tidak ada; item arsip hanya-baca) | |
| papan atau arsip | terhapus | `item.deleted` | `{"id","reason":"deleted"}` |
| intake | terhapus | `intake.deleted` | `{"id"}` |

**Satu definisi `reason`:**
- Di Fase 2, payload `item.deleted` **selalu** membawa `reason`, berisi `"archived"` atau `"deleted"`.
- Event lama tanpa `reason` dibaca sebagai `"deleted"`.
- Konstanta ada sekali di `events` (Go) dan di `ProjectSync` (web).
- Klien membuang relasi yang menyentuh id hanya untuk `"deleted"`.
- **Web baru tidak menampilkan toast realtime** untuk `reason:"archived"` maupun untuk aktor sistem (arsip otomatis, unsnooze).

**Versi dan respons:**
- Versi item selalu naik pada setiap perpindahan. Versi di envelope event = versi **sesudah** arsip atau pulihkan, sehingga tombstone `deletedItems` di `ProjectSync.putItem` tidak menahan `item.created` berikutnya.
- `AcceptIntake` dan `unarchive` selalu menaikkan versi, bahkan bila status tujuan sama dengan status sekarang. Pada kasus itu `Move` mengambil jalur `reorder()` dan tidak memancarkan event.
  - Keduanya menjalankan `transition` internal dengan emit-nya ditekan, lalu memanggil **tepat satu** `EmitItemChange(before = keadaan intake/arsip)`.
- Aksi arsip, pulihkan, dan intake (accept/decline/duplicate/snooze/reopen) menjawab **204** atau `{id, version}`, tidak pernah DTO yang akan dimasukkan klien ke `base.items`.
- DTO dari lookup dan halaman arsip disimpan di cache TanStack terpisah, tidak di store `ProjectSync`.
- Unit test: arsip → pulihkan; respons datang sebelum echo; echo datang sebelum respons.

**Gerbang hanya untuk aktor anggota.** Gerbang arsip dan intake (`item_archived`, `item_in_intake`) hanya berlaku untuk aktor `member`. Gerakan pemohon dan sistem tidak pernah mendapat `ErrStale` karena gerbang ini, supaya tombol konfirmasi tidak pernah mati karena keadaan internal.

#### 5.0.5a Operasi massal
- `ReassignStatus`, "arsipkan semua di kolom", `auto-archive`, `carry-over`, dan hapus siklus yang menyentuh **lebih dari 100 item** tetap menulis riwayat, aktivitas, dan kenaikan versi per item. Bedanya, operasi ini **tidak** memancarkan event per item, melainkan satu `project.resync` di akhir transaksi (pola importer Trello).
- Di bawah 100 item, event per item seperti biasa.
- Alasannya: antrean kirim WebSocket (256 frame) tidak meledak dan tidak memicu badai resync. Tab lama juga memuat ulang dengan benar pada `project.resync`.
- Angka 100 adalah konstanta yang didokumentasikan.

#### 5.0.6 Event, frame, dan keamanan tab lama (butir g)
Tipe event baru:
- `status.updated` (payload `{"statuses":[…]}`, daftar lengkap berurutan);
- `relation.created`/`relation.deleted`;
- `attachment.created`/`attachment.deleted`;
- `cycle.created`/`cycle.updated`/`cycle.deleted`;
- `module.created`/`module.updated`/`module.deleted`;
- `view.created`/`view.updated`/`view.deleted` (hanya view bersama);
- `intake.created`/`intake.updated`/`intake.deleted`.

Frame user baru: `{"type":"views_changed","project_id"}`.

| Perubahan | Tab lama (protokol 2) terhadap api Fase 2 | Web Fase 2 terhadap api 1.1 (rollback) |
|---|---|---|
| Field DTO dan snapshot baru | Diabaikan | Field tidak ada → dianggap kosong; UI Fase 2 disembunyikan bila `snapshot.protocol < 3` |
| Protokol 3 | Bilah "Versi baru…" + Muat ulang (gerbang 1.1) | Server lebih rendah: tanpa gerbang (aturan 1.1) |
| `status.updated` | Diabaikan; kolom basi sampai dimuat ulang. Kartu yang dipindah ke status baru tidak tampil di tab itu | – |
| Arsip / pulihkan / terima intake | Benar (`item.deleted` / `item.created`) | – |
| `intake.*`, `cycle.*`, `module.*`, `view.*`, `relation.*`, `attachment.*`, frame `views_changed` | Diabaikan (`ProjectSync.applyToBase` default, `socket.ts` default) | – |
| PATCH/move dari tab lama | Tidak mengirim field baru, server mempertahankannya. Item arsip → 409 `item_archived`. Status terhapus → 422 `invalid_status` | Request dengan field baru → 400 (alasan urutan rollback: web dulu) |
| DB sudah 0022, api di-rollback ke 1.1 | – | Butuh Fase 1.1 Task 15 (migrate toleran DB lebih baru). Item arsip dan intake muncul lagi di papan (tanpa kehilangan data). Pencarian, lampiran, dan siklus tidak tersedia. Login dan notifikasi normal (trigger 0013). Dicatat di README sebagai degradasi yang diterima |

**Rekonsiliasi saat maju lagi** (setelah jendela rollback). Langkahnya berjalan saat api start dan di setiap putaran job `auto-archive`:
- Item arsip yang kategorinya bukan `done`/`cancelled` (dipindah oleh api 1.1) dipulihkan dengan aktor Sistem, lewat routing normal dan aturan operasi massal.
- Burndown memperlakukan `deleted_at` sebagai keluar dari cakupan sejak waktu itu, karena api 1.1 tidak menulis baris cakupan saat menghapus.
- Baris lampiran milik item terhapus disapu (§5.6).

**Prune event (butir h, catatan saja):** Fase 2 tidak mengubah `events.Prune` (retensi 30 hari, `jobs.EventRetention`) dan tidak menghapus event di luar job itu. Event Fase 2 memakai bentuk dan kolom `project_events` yang sama, jadi webhook Fase 3 bisa memakai kursor tanpa migrasi data. View pribadi sengaja tidak pernah ditulis ke `project_events`.

#### 5.0.7 Konstanta dan job baru
Kunci advisory di rentang `0x706d_00xx` (`jobs/prune.go`):
- `0x706d_0003`: `auto-archive`, tiap jam;
- `0x706d_0004`: `unsnooze-intake`, tiap 10 menit;
- `0x706d_0005`: `attachment-sweep`, tiap 6 jam.

Ketiganya didaftarkan di `jobs.DefaultJobs`.

### 5.1 Status kustom

**Izin:** hanya admin (roadmap Ruling), ditambah `RequireWrite` (proyek terlihat dan tidak diarsipkan). Kode ada di paket baru `internal/statuses`. Paket ini boleh mengimpor `workflow`; `projects` tidak boleh. Setiap endpoint membaca ulang status di bawah kunci proyek.

**API:**
- `POST /api/projects/{id}/statuses` `{name, category, color}` → 201 `{status}`. Status baru diletakkan setelah status terakhir berkategori sama (atau di posisi kategori itu menurut urutan kategori, bila kategorinya belum punya status).
- `PATCH /api/statuses/{id}` `{name?, color?, category?}`.
- `PUT /api/projects/{id}/statuses/order` `{status_ids:[…]}`: daftar harus lengkap dan sama persis dengan status proyek, lalu posisi ditulis ulang `0..n-1`.
- `DELETE /api/statuses/{id}?move_to=<statusId>` (tujuan sebagai parameter query, bukan body).

**Validasi:**
- Nama dipangkas, 1–40 karakter, unik tanpa peka huruf besar per proyek. Pelanggaran → 409 `status_name_taken` "Nama status sudah dipakai di proyek ini."
- Warna dari palet yang sama dengan label (`ColorPicker`).
- Maksimal 20 status → 409 `too_many_statuses` "Maksimal 20 status per proyek."

**Invarian:**
- Minimal satu status untuk kategori `unstarted`, `started`, `awaiting_confirmation`, `done`, `cancelled`. `backlog` dan `review` boleh tidak ada. Pelanggaran → 409 `status_required` "Proyek harus punya minimal satu status {Kategori}."
- Kategori hanya bisa diganti bila status itu **tidak punya item sama sekali** (termasuk item arsip, intake, dan yang terhapus lunak, karena FK `work_items.status_id`). Pelanggaran → 409 `status_not_empty` "Kosongkan status ini dulu untuk mengganti kategorinya."
- Status berkategori `awaiting_confirmation` yang punya konfirmasi `pending` tidak bisa dihapus → 409 `status_has_pending_confirmation` "Masih ada task yang menunggu konfirmasi pemohon di status ini."
- **Tujuan hapus** (§4.2): kategori sama, atau keduanya kategori terbuka. Selain itu → 422 `invalid_move_target` "Pilih status tujuan dengan kategori yang sama." Tujuan tidak boleh status yang dihapus.

**Hapus, dalam satu transaksi:**
1. `RequireWrite`, lalu kunci baris status.
2. `workflow.ReassignStatus(ctx, tx, from, to, actor)` mengunci item berurutan id dan, untuk setiap item hidup (termasuk arsip dan intake):
   - `MoveItemStatus` (sort key tetap);
   - `items.RecordStatus` dengan `source='reassign'`;
   - aktivitas `status_changed` dengan `data.reason = "status_deleted"`;
   - `EmitItemChange`.

   Item terhapus lunak hanya mendapat `MoveItemStatus` dan baris riwayat, tanpa event. Tidak ada aturan pemohon, notifikasi, atau email (kategori tidak berubah secara bermakna).
3. `DELETE` status.
4. Emit `status.updated`.

**Ruling:** tanpa batas jumlah item per hapus. Di atas 100 item berlaku aturan operasi massal (§5.0.5a) — alasan: operasi admin yang jarang, satu transaksi menjamin konsistensi, dan 1.000 item kira-kira 1–2 detik di bawah kunci proyek — risiko: papan proyek itu tertahan beberapa detik. Builder mengukur angkanya dengan 2.000 item.

**Efek ke kode lain:**
- Job tutup otomatis (`jobs/expire.go`) mencari status `done` tujuannya **di bawah kunci proyek** (di dalam `Move`), bukan sebelum kunci diambil. Dengan begitu, status Done yang baru dihapus tidak pernah dipakai.
- `projects.StatusByCategory` (status kategori itu dengan posisi terendah) tetap menjadi aturan "status pertama" untuk redirect `workflow` (tolak pemohon → `started`/`unstarted` pertama, Done → Menunggu Konfirmasi pertama). Dicatat di doc comment.
- Halaman pemohon membaca `status_category`, jadi aman terhadap ganti nama.
- `item_status_history` menyimpan salinan nama, jadi aman terhadap hapus (Ruling 1.1).

**UI** (Pengaturan proyek `/p/[key]/settings`, bagian baru **Status**):
- Daftar berurutan. Tiap baris: pegangan seret (dnd-kit sortable; di HP tombol ↑/↓ 44 px), titik warna (`ColorPicker`), nama yang bisa disunting inline, pilihan kategori, jumlah task "12 task", dan menu ⋯ › **Hapus**.
- Pilihan kategori nonaktif bila ada task, dengan teks bantu yang **terlihat** di bawahnya (dihubungkan lewat `aria-describedby`, bukan tooltip pada kontrol nonaktif): "Kosongkan status ini dulu untuk mengganti kategorinya."
- Label kategori: Backlog · Belum mulai · Sedang dikerjakan · Review · Menunggu Konfirmasi · Selesai · Dibatalkan. Masing-masing punya teks bantu satu baris; untuk Menunggu Konfirmasi: "Task di sini mengirim email konfirmasi ke pemohon."
- **+ Tambah status**: baris baru dengan nama, kategori (bawaan "Sedang dikerjakan"), dan warna. Status itu diletakkan setelah status terakhir berkategori sama.
- Dialog hapus:
  - judul: "Hapus status "In Review"?";
  - isi: "12 task (termasuk 3 di arsip) akan dipindah ke:" + select yang hanya berisi tujuan yang sah;
  - tombol: **Batal** / **Hapus dan pindahkan**.
  - Bila status kosong: "Status ini kosong dan akan langsung dihapus."
- Anggota non-admin melihat daftar hanya-baca dengan catatan "Hanya admin yang bisa mengubah status."
- Urutan disimpan otomatis setelah diseret. Error ditampilkan inline di baris.
- Keadaan memuat: skeleton 5 baris. Gagal memuat: "Status tidak bisa dimuat." + **Coba lagi**.

### 5.2 Isian item baru, sub-task, relasi

**Kolom** (0015): `start_date`, `estimate_points`, `parent_id`.

**Validasi di Go** (di bawah kunci proyek, sehingga aturan antarbaris terserialisasi):
- `start_date` ≤ `due_date` bila keduanya ada → 422 `invalid_dates` "Tanggal mulai harus sebelum atau sama dengan tenggat."
- `estimate_points` bilangan bulat 0–100 → 422 `invalid_estimate` "Estimasi harus angka 0–100."
- `parent_id` → 422 `invalid_parent` dengan pesan per kasus:
  - item sendiri: "Task tidak bisa menjadi induk dirinya sendiri.";
  - beda proyek, terhapus, diarsipkan, atau intake: "Induk harus task aktif di proyek yang sama.";
  - induk adalah sub-task: "Sub-task tidak bisa punya sub-task.";
  - item punya sub-task: "Task yang punya sub-task tidak bisa dijadikan sub-task."

**API:**
- `PATCH /api/items/{id}` menerima `start_date` (Opt), `estimate_points` (Opt), `parent_id` (Opt), `cycle_id` (Opt, §5.7), `module_ids` (§5.8).
- `POST /api/projects/{id}/items` menerima `start_date`, `estimate_points`, `parent_id`, `cycle_id`, `module_ids`, `intake` (bool, §5.5).
- `UpdateItemFields` diperluas dengan kolom baru.

**Aktivitas:** `start_changed`, `estimate_changed`, `parent_changed` (`{from:{id,key},to:{id,key}}`).

**Ruling (token input cepat):** token tidak bertambah. Konteks halaman yang mengisi siklus, modul, atau induk (input cepat di halaman siklus, modul, atau daftar sub-task) — alasan: token baru menambah beban hafalan — risiko: tidak ada.

**Hapus induk:** di transaksi yang sama, sub-task dilepas (`parent_id = NULL`, versi naik, `item.updated` per anak, aktivitas `parent_changed`). Sub-task tidak ikut terhapus.

**Ruling (warisan dari induk, B3):** sub-task yang dibuat lewat input cepat sub-task di panel induk mewarisi `cycle_id` induk **hanya saat dibuat**. Modul tidak diwarisi. Setelah dibuat, induk dan anak independen. Alasan: sub-task hampir selalu dikerjakan di sprint yang sama, tetapi pewarisan terus-menerus akan mengejutkan. Risiko: anak tertinggal di siklus lama saat induk dipindah; daftar sub-task menampilkan siklus masing-masing.

**Ruling (progres sub-task):** progres = jumlah anak berkategori `done` / (jumlah anak − anak `cancelled`), dihitung di klien dari anak yang ada di papan. Anak arsip tidak dihitung di pembilang maupun penyebut — alasan: tanpa event tambahan ke induk setiap anak berubah — risiko: angka sedikit berbeda setelah anak diarsipkan (keduanya Done/Dibatalkan, jadi rasionya tetap masuk akal).

**Relasi** — tabel `item_relations`:
- Kolom: `id uuid PK`, `project_id` (FK CASCADE), `from_item_id`, `to_item_id` (FK `work_items` CASCADE), `kind text CHECK IN ('blocks','duplicate_of','relates_to')`, `created_by uuid`, `created_at`.
- Constraint: CHECK `from_item_id <> to_item_id`, unik `(from_item_id, to_item_id, kind)`, dan index unik `(least(from,to), greatest(from,to)) WHERE kind = 'relates_to'`. Index `(to_item_id)`.
- API: `POST /api/items/{id}/relations` `{kind, item_id}` dengan `kind` ∈ `blocks`, `blocked_by`, `duplicate_of`, `relates_to`. `blocked_by` disimpan sebagai `blocks` terbalik. `DELETE /api/relations/{id}`. Keduanya memakai `RequireWrite`.
- **Ruling (pengecualian intake, M4):** satu-satunya relasi yang boleh berasal dari item intake adalah `duplicate_of` yang dibuat oleh aksi Intake › Tandai duplikat (§5.5). Relasi ini dari item yang ditolak ke task aktif, dan tampil di task tujuan sebagai "Punya duplikat: BIL-150 (ditolak di Intake)". Endpoint relasi umum tetap menolak item intake. Alasan: jejak duplikat berguna dan arahnya aman. Risiko: satu cabang khusus di validasi.
- Kesalahan:
  - beda proyek, terhapus, atau intake → 422 `invalid_relation` "Relasi hanya antar-task aktif di proyek yang sama.";
  - relasi sudah ada → 409 `relation_exists` "Relasi ini sudah ada.";
  - A memblokir B padahal B memblokir A → 409 `relation_cycle` "Dua task tidak bisa saling memblokir." Siklus yang lebih panjang tidak dicek; Gantt Fase 3 harus toleran.
- Event: `relation.created` (DTO `{id, project_id, kind, from_item_id, to_item_id, created_at}`) dan `relation.deleted` `{id}`. Aktivitas `relation_added`/`relation_removed` di **kedua** item.
- Item dihapus → baris relasinya dihapus di transaksi yang sama tanpa event. Ini berlaku juga untuk item intake yang dihapus (`intake.deleted`). Klien membuang relasi yang menyentuh id dari `item.deleted` dengan `reason:"deleted"` atau dari `intake.deleted`. Item diarsipkan → relasi tetap ada.

**UI panel task** (`ItemPanel` / `Fields`). Urutan panel tetap:
1. header + baris induk;
2. isian (grid 2 kolom mulai `md`);
3. Deskripsi;
4. Sub-task;
5. Relasi;
6. Lampiran;
7. Pemohon;
8. Komentar;
9. Aktivitas.

Bagian Sub-task, Relasi, dan Lampiran punya header yang bisa dilipat beserta hitungannya ("Sub-task · 2/5", "Relasi · 3", "Lampiran · 4"). Bagian yang berisi terbuka; bagian kosong tampil sebagai satu baris "+ Tambah …". Di HP: mini-nav lengket ke tiap bagian, atau semua bagian di bawah Deskripsi dilipat (builder memilih salah satu, lalu dicek UI Designer).
- Kolom baru:
  - "Tanggal mulai" (input tanggal), di sebelah "Tenggat";
  - "Estimasi": chip 1 · 2 · 3 · 5 · 8 · 13 dalam `role="radiogroup"` + "Lainnya…" (input angka) + "Kosongkan";
  - "Siklus (sprint)" (select, §5.7);
  - "Modul" (multi-select, §5.8).
- **Induk:** di bawah judul tampil "↳ Sub-task dari BIL-140 Judul induk" (tautan) + tombol "Lepas dari induk". Menu ⋯ task mendapat "Jadikan sub-task dari…" (pemilih task).
- **Bagian "Sub-task"** (hanya untuk task yang bukan sub-task):
  - daftar anak dengan status, assignee, dan progres "2/5 selesai". Bila semua anak dibatalkan, progres menjadi "Semua dibatalkan";
  - input cepat sendiri "Tambah sub-task… (Enter)" (status bawaan sama dengan input cepat biasa, `parent_id` terisi, `cycle_id` induk diwarisi saat dibuat);
  - kosong: baris "+ Tambah sub-task".
- **Bagian "Relasi":** hanya grup yang berisi yang ditampilkan, dari Memblokir · Diblokir oleh · Duplikat dari · Punya duplikat · Terkait. Tiap baris: kunci, judul, status, dan tombol × (aria-label "Hapus relasi"). Tombol **+ Tambah relasi** membuka popover berisi jenis lalu pemilih task.
- **Pemilih task:** combobox atas item proyek di store (kunci atau judul). Item di luar store (arsip) memakai `/api/search` yang dibatasi proyek. Kunci yang tidak ditemukan: "Task tidak ditemukan."
- **Kartu papan dan baris Daftar.** Urutan meta: tipe · prioritas · Diblokir · poin · sub-task · lampiran · tenggat · avatar.
  - chip "Diblokir": chip outline dengan teks `--danger` + ikon `Ban`, **bukan** `chip-high` (yang berarti prioritas). Muncul bila ada relasi `blocks` ke item ini dari task yang belum Selesai/Dibatalkan;
  - chip poin ("3");
  - ikon `ListTree` + "2/5" bila punya sub-task;
  - ikon `Paperclip` + jumlah bila `attachment_count > 0`;
  - baris kecil "↳ BIL-140" pada sub-task.

  Semua chip punya teks atau `aria-label`.
- **HP:** isian dalam satu kolom, pemilih sebagai sheet, setiap baris relasi dan sub-task ≥ 44 px.

### 5.3 Arsip

**Item:**
- `POST /api/items/{id}/archive` dan `POST /api/items/{id}/unarchive` (penulis mana saja, `RequireWrite`). Respons 204 / `{id, version}` (§5.0.5).
- Hanya item berkategori `done` atau `cancelled` → 409 `archive_not_closed` "Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan." Akibatnya item arsip tidak pernah punya konfirmasi berjalan, dan pemohon tidak bisa membalas (task sudah selesai atau dibatalkan).
- **Ruling (B1):** item intake (`pending`/`snoozed`/`declined`) **tidak pernah** diarsipkan, baik manual maupun otomatis. Gerbangnya → 409 `item_in_intake`, dan job menyaringnya di `WHERE`. Item yang ditolak tetap di tab "Ditolak" dan bisa dibuka lagi; tidak ada transisi intake → arsip. Alasan: Intake tetap mandiri. Risiko: item yang ditolak menumpuk, tetapi bisa disaring di tab itu.
- **Ruling (B3):** induk yang punya sub-task belum diarsipkan di kategori terbuka → 409 `has_open_subtasks` "Selesaikan atau lepaskan sub-task dulu sebelum mengarsipkan."
  - Arsip otomatis dan "arsipkan semua di kolom" melewati induk seperti itu, dan jumlah yang dilewati dilaporkan ("45 diarsipkan, 3 dilewati karena sub-task belum selesai").
  - Sub-task tidak pernah ikut diarsipkan secara berantai.

  Alasan: mencegah induk hanya-baca yang masih punya pekerjaan hidup, dan mencegah cascade yang mengejutkan. Risiko: satu cek tambahan.
- **Ruling:** item arsip **hanya-baca** untuk aktor anggota. PATCH, move, komentar, lampiran, relasi baru, dan jadi induk → 409 `item_archived` "Task ini diarsipkan. Pulihkan dulu untuk mengubahnya." Hapus tetap boleh.
  - Gerbangnya ada di `applyPatch`, `workflow.Move`, `comments` create/edit, lampiran, dan relasi.
  - Aktor pemohon dan sistem **tidak** terkena gerbang ini (§5.0.5). Item arsip memang tidak pernah punya konfirmasi berjalan.

  Alasan: satu aturan sederhana, dan routing event tetap benar. Risiko: harus memulihkan dulu untuk sekadar berkomentar.
- **Bulk:** `POST /api/projects/{id}/archive-closed` `{status_id}` mengarsipkan semua item yang memenuhi syarat di satu kolom Selesai/Dibatalkan, dalam satu transaksi, terkunci berurutan id. Di atas 100 item berlaku aturan operasi massal (§5.0.5a). Respons `{archived, skipped}`.
- **Event:** `item.deleted` `{id, reason:"archived"}` / `item.created`. Aktivitas `archived` / `unarchived`.
- **Ruling (B2, pulihkan harus bertahan):** `unarchive` (termasuk **Urungkan**) mengisi `work_items.unarchived_at = now()`. Item hanya memenuhi syarat arsip otomatis bila `greatest(at terakhir item_status_history, unarchived_at)` lebih tua dari N hari. Alasan: aturan paling sederhana yang bertahan. Risiko: satu kolom tambahan.
- **Arsip otomatis:**
  - `projects.auto_archive_days` (NULL = mati, bawaan) diubah lewat `PATCH /api/projects/{id}` (admin).
  - Job `auto-archive` tiap jam, per proyek yang tidak diarsipkan. Item yang diarsipkan dengan aktor "Sistem":
    - hidup, bukan intake, berkategori `done`/`cancelled`;
    - memenuhi syarat B2;
    - bukan induk dengan sub-task terbuka.

    Batas 200 item per proyek per putaran, satu transaksi per proyek. Batas waktu dihitung di Go (§3).
- **Baca:**
  - `GET /api/projects/{id}/archived?q=&cursor=` (urut `archived_at DESC, id DESC`, 50 per halaman, `q` cocok ke kunci atau judul);
  - `GET /api/items/lookup?key=BIL-142` (§5.9) mengembalikan item arsip;
  - panel item arsip dibuka dari hasil lookup.

**Proyek:**
- `POST /api/projects/{id}/archive` dan `/unarchive`, khusus admin, memakai `projects.archived_at` yang sudah ada. Emit `project.updated` dan `BroadcastProjectsChanged`.
- Proyek arsip tetap bisa dibuka oleh yang boleh melihatnya, tetapi `mutation.RequireWrite` mengembalikan 409 `project_archived` "Proyek ini diarsipkan. Admin bisa memulihkannya." untuk semua penulisan anggota.
- **Ruling:** alur pemohon dan job tutup otomatis tetap berjalan di proyek arsip (keduanya tidak lewat `RequireWrite`) — alasan: pemohon tidak boleh terjebak karena keputusan internal — risiko: komentar pemohon bisa masuk ke proyek arsip (tetap terlihat dan memicu notifikasi).
- `GET /api/projects?archived=1` mengembalikan proyek arsip yang terlihat. `ListViewableProjects` tetap menyaring yang aktif.

**UI:**
- Menu ⋯ task: **Arsipkan**. Untuk task yang tidak memenuhi syarat, item menu itu nonaktif dan **alasannya tampil sebagai teks sekunder di item itu**, misalnya "Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan." atau "Sub-task belum selesai."
- Setelah mengarsipkan dari panel: panel tertutup, lalu muncul **snackbar aksi** berisi "BIL-142 diarsipkan." + **Urungkan**.
  - Komponen baru: `role="status"`, bawah tengah, ±10 detik, di atas `--sysbar-h`, terpisah dari toast realtime (yang tidak pernah muncul untuk aksi sendiri).
  - Hitungan waktunya berhenti saat disorot kursor atau difokus.
  - Setelah snackbar hilang, fokus kembali ke heading kolom.
- Menu kolom berkategori Selesai/Dibatalkan: "Arsipkan semua di kolom ini…" membuka dialog "Arsipkan 48 task di kolom {nama kolom}?" — "Task tetap bisa dicari dan dipulihkan dari halaman Arsip." — **Batal** / **Arsipkan**. Bila ada yang dilewati, hasilnya ditampilkan inline: "45 diarsipkan. 3 dilewati karena sub-task belum selesai."
- Halaman `/p/[key]/archive`:
  - judul "Arsip", kotak "Cari di arsip";
  - baris: kunci, judul, status, "Diarsipkan 3 Des", tombol **Pulihkan**;
  - kosong: "Belum ada task yang diarsipkan.";
  - pencarian tanpa hasil: "Tidak ada task arsip yang cocok dengan "{q}".";
  - memuat: skeleton baris; gagal: "Arsip tidak bisa dimuat." + **Coba lagi**.
- **Panel item arsip:**
  - banner atas "Task ini diarsipkan pada 3 Des 2026." + **Pulihkan**;
  - semua isian ditampilkan sebagai **teks hanya-baca** (bukan kontrol nonaktif);
  - **Unduh** lampiran, **Salin tautan**, dan **Pulihkan** tetap aktif.
- Pengaturan proyek › **Arsip otomatis**:
  - select "Mati (bawaan)" · "Setelah 7 hari" · "14 hari" · "30 hari" · "60 hari" · "90 hari";
  - teks bantu: "Task berkategori Selesai dan Dibatalkan diarsipkan otomatis setelah sekian hari tanpa perubahan status. Task yang dipulihkan dihitung ulang dari saat dipulihkan."
- Pengaturan proyek › **Zona berbahaya** (admin): "Arsipkan proyek" membuka dialog "Arsipkan proyek {nama}?" — "Proyek disembunyikan dari sidebar dan tidak bisa diubah. Pemohon tetap bisa membalas lewat tautannya. Admin bisa memulihkannya kapan saja." — **Batal** / **Arsipkan proyek**.
- Proyek arsip: banner "Proyek ini diarsipkan." (+ **Pulihkan** untuk admin). Sidebar mendapat grup tertutup "Diarsipkan (2)" di bagian bawah, hanya bila ada.

### 5.4 Navigasi dan header proyek
Header proyek tersusun dalam tiga baris:
1. Judul proyek, Presence, dan **satu** ikon ⚙ Pengaturan. ⚙ tidak diulang di baris tab.
2. Tab bergaris bawah, tinggi `h-10`: **Task** (`/p/[key]`) · **Siklus** (`/cycles`) · **Modul** (`/modules`) · **Intake** (`/intake`; lencana jumlah menunggu dari snapshot, dengan aria-label "Intake, 5 menunggu") · **Arsip** (`/archive`).
3. Toolbar khusus tab Task: `[Tampilan ▾] [Cari…] [filter] … [Menampilkan 12 dari 340] [Papan | Daftar]`. Pengalih tampilan ada di ujung kanan, dengan aria-label `ViewToggle` "Papan atau daftar".
   - **≥ 1280 px:** filter inline Penerima tugas, Label, Tipe, Prioritas, Siklus. Status, Modul, Tenggat, Tanggal mulai, dan Pemohon ada di bawah **+ Filter**.
   - **768–1279 px:** pola HP, yaitu satu tombol "Filter · 2" yang membuka popover. Filter aktif tampil sebagai chip yang bisa dibuang di baris kedua (hanya bila ada).

Di HP, tab menjadi baris chip yang bisa digeser horizontal (tinggi 44 px), dan filter tetap memakai sheet 1.1.

**Istilah:** tampilan List disebut **"Daftar"** di semua teks UI (pengalih, palette, shortcut, kolom). Nama komponen kode (`ListView`) dan nilai `layout: "list"` tidak berubah.

Segmen URL berbahasa Inggris, mengikuti `settings`/`import` yang sudah ada.

**Ruling:** lencana intake hanya untuk proyek yang sedang dibuka — alasan: hitungan lintas proyek butuh endpoint dan frame tambahan — risiko: permintaan baru di proyek lain tidak terlihat dari sidebar.

### 5.5 Intake

**Model** (0017): `intake_state` NULL untuk item biasa. Item intake dibuat dengan `intake_state='pending'` di status `backlog` pertama (atau `unstarted` pertama bila tidak ada backlog), dan dicatat di riwayat status dengan `source='create'`.

**Aturan:**
- Item intake (pending, snoozed, atau declined) tidak di papan, tidak di siklus (`cycle_id` wajib NULL), tidak bisa diarsipkan (B1), dan tidak bisa jadi induk, sub-task, atau target relasi. Satu-satunya pengecualian relasi ada di §5.2. Pelanggaran → 409 `item_in_intake` "Terima task ini dulu dari Intake."
- `workflow.Move` untuk aktor anggota menolak item intake dengan kode yang sama. Hanya fungsi intake di `workflow` yang memindah statusnya. Gerakan pemohon dan sistem tidak terkena gerbang ini (§5.0.5).
- Semua aksi intake menjawab 204 atau `{id, version}` (§5.0.5).
- Komentar, pemohon, lampiran, dan PATCH isian biasa boleh. Event-nya `intake.updated` (routing §5.0.5).

**API** (penulis mana saja, `RequireWrite`):
- `POST /api/projects/{id}/items` dengan `"intake": true`. Snapshot berisi daftar `intake` (pending + snoozed).
- `GET /api/projects/{id}/intake?state=declined&cursor=` untuk tab Ditolak.
- `POST /api/items/{id}/intake/accept` `{status_id, assign_to_me?, cycle_id?}` → `workflow.AcceptIntake`:
  - status tujuan harus berkategori terbuka (`backlog`/`unstarted`/`started`/`review`), selain itu 422 `invalid_status`;
  - perpindahan lewat `transition` biasa dengan emit ditekan;
  - versi selalu naik, `intake_state='accepted'`, lalu tepat satu `item.created` (§5.0.5);
  - bila `cycle_id` diisi, baris cakupan ditulis dengan `source='intake_accept'` (§5.7).
- `POST /api/items/{id}/intake/decline` `{reason?, notify_requester?}` → `workflow.DeclineIntake`:
  - pindah ke `cancelled` pertama lewat `transition`, dengan aturan 5 (email pembatalan ke pemohon bila ada email dan `notify_requester` tidak false; bawaan aktif, sama dengan dialog Batalkan);
  - `intake_state='declined'`;
  - alasan (opsional, ≤ 1000 karakter) disimpan sebagai komentar internal.
- `POST /api/items/{id}/intake/duplicate` `{item_id, notify_requester?}`: tolak, lalu membuat relasi `duplicate_of` dari item ini (sekarang `declined`) ke task aktif di proyek yang sama. Ini pengecualian eksplisit di §5.2.
- `POST /api/items/{id}/intake/snooze` `{until}`: tanggal WIB (dihitung di Go) > hari ini dan ≤ 365 hari, selain itu 422 `invalid_snooze` "Pilih tanggal setelah hari ini." Status `snoozed`.
- `POST /api/items/{id}/intake/reopen`: dari `declined` atau `snoozed` ke `pending`. Dari declined, status dipindah ke backlog/unstarted pertama lewat `workflow`.
- Keadaan yang salah (misalnya terima item yang bukan intake) → 409 `not_in_intake` "Task ini tidak ada di Intake."
- Job `unsnooze-intake`: `snoozed` yang `intake_snoozed_until` ≤ hari ini (WIB) kembali `pending` (aktor Sistem, `intake.updated`).

**Aktivitas:** `intake_accepted`, `intake_declined` (`{reason}`), `intake_duplicate` (`{item:{id,key}}`), `intake_snoozed` (`{until}`), `intake_reopened`.

**UI** `/p/[key]/intake`:
- Judul "Intake". Subjudul: "Permintaan yang belum disaring. Terima untuk memasukkannya ke papan."
- Input cepat di atas: placeholder "Catat permintaan… (Enter)", token sama dengan input cepat papan.
- Tab: **Menunggu (5)** · **Ditunda (2)** · **Ditolak**. Bar filter 1.1 (assignee, label, tipe, prioritas, teks) bekerja di atas daftar dengan evaluator yang sama (`intake_states` diisi sesuai tab, §5.9). Tanpa hasil: "Tidak ada permintaan yang cocok dengan filter."
- **≥ 1280 px:** split view inline **non-modal**:
  - daftar kiri (kunci, tipe, judul, pemohon, "dicatat 2 jam lalu oleh Budi");
  - panel varian intake di kanan, dengan bilah aksi di atas.
- **< 1280 px dan HP:** daftar selebar penuh. Ketuk atau klik membuka sheet panel biasa dengan bilah aksi lengket: **Terima** (utama) · **Tolak** · ⋯ (Tandai duplikat, Tunda).
- **Panel varian intake:**
  - chip status diganti "Menunggu disaring" / "Ditunda sampai Sen, 22 Des" / "Ditolak";
  - kontrol Status, Siklus, Sub-task, dan Relasi disembunyikan (API tetap menjawab 409 `item_in_intake`).
- Memuat: skeleton baris. Gagal: "Intake tidak bisa dimuat." + **Coba lagi**.
- Shortcut `N` di halaman ini memfokus "Catat permintaan…" (§5.11).
- **Dialog Terima:** "Terima BIL-150 ke papan". Isinya Status (bawaan `unstarted` pertama), centang "Tugaskan ke saya", dan Siklus (opsional). Tombol **Terima**.
- **Dialog Tolak:**
  - judul: "Tolak permintaan?";
  - textarea "Alasan (opsional, dicatat sebagai komentar internal)";
  - centang "Beri tahu pemohon lewat email bahwa permintaannya dibatalkan." (hanya bila ada email pemohon; bawaan aktif);
  - tombol: **Batal** / **Tolak**.
- **Tandai duplikat:** "Duplikat dari…" + pemilih task + **Tandai duplikat**.
- **Tunda:** menu "Tunda sampai…" berisi Besok · Senin depan · 1 bulan lagi · Pilih tanggal…. Baris yang ditunda menampilkan "Ditunda sampai Sen, 22 Des".
- Baris yang ditolak: tombol **Buka lagi**.
- Kosong: "Semua permintaan sudah disaring." / "Tidak ada yang ditunda." / "Belum ada yang ditolak."

### 5.6 Lampiran

**Penyimpanan:**
- Paket baru `internal/storage`, interface `Store` dengan:
  - `Put(ctx, key, r io.Reader) (size int64, sha256 []byte, err error)`;
  - `Open(ctx, key) (io.ReadSeekCloser, error)`;
  - `Delete(ctx, key) error`;
  - `Walk(ctx, fn func(key string, modTime time.Time) error) error`.
- Implementasi `DiskStore` di atas `UPLOAD_DIR`:
  - file sementara di `UPLOAD_DIR/tmp`, lalu fsync dan rename ke `UPLOAD_DIR/attachments/<2 karakter>/<key>`;
  - `key` = 32 byte acak hex, bukan id, dan tidak pernah dikirim ke klien;
  - interface ini disiapkan untuk S3 nanti (spec §8.1).
- `UPLOAD_DIR` kosong → fitur lampiran mati: 503 `uploads_disabled` dan UI menyembunyikan bagian lampiran.

**Tabel `attachments`** (0021):
- `id uuid PK`, `project_id` (FK CASCADE), `item_id` (FK `work_items` CASCADE);
- `uploader_user_id uuid`;
- `file_name text` (dibersihkan: tanpa path, tanpa karakter kontrol, ≤ 255 byte UTF-8, kosong → "lampiran");
- `content_type text` (**hasil sniff**, bukan dari klien);
- `size_bytes bigint`, `sha256 bytea`;
- `storage_key text UNIQUE`, `thumb_key text NULL`;
- `width int NULL`, `height int NULL`;
- `created_at`.
- Index `(item_id, created_at)`.

**Tabel `deleted_attachments`** (0021): `storage_key text PK`, `thumb_key text NULL`, `deleted_at timestamptz`. Diisi di transaksi yang sama ketika baris `attachments` dihapus (hapus lampiran atau hapus item), dan menjadi sumber masa tenggang sweep.

**Unggah** — `POST /api/items/{id}/attachments`. Body mentah (`application/octet-stream`, satu file per request), nama di header `X-File-Name` (UTF-8 percent-encoded). Urutan:
1. Sesi dan cek Origin (middleware yang ada). `mutation.ID`.
2. **Cek awal tanpa kunci**, dalam transaksi baca singkat yang langsung ditutup: item ada dan terlihat, tidak diarsipkan, proyek tidak diarsipkan, jumlah lampiran < 50 (→ 409 `too_many_attachments` "Maksimal 50 lampiran per task."), sisa disk ≥ 1 GiB (`Statfs`; bila kurang → 507 `storage_full` "Penyimpanan server hampir penuh. Hubungi admin.").
3. **Stream di luar transaksi** ke `Store.Put` lewat `http.MaxBytesReader(20 MiB + 1)`. Lewat batas → 413 `file_too_large` "Ukuran file maksimal 20 MB.", lalu file sementara dihapus. Deadline baca per request 10 menit (`http.ResponseController`).
4. **Sniff** 512 byte pertama (`http.DetectContentType`). Untuk PNG/JPEG/GIF/WebP hasil sniff:
   - `image.DecodeConfig` (maks. 40 megapiksel). Decode penuh dibatasi semaphore proses (mis. 2 sekaligus), dan yang lain menunggu dengan batas waktu;
   - buat thumbnail JPEG 480 px sisi terpanjang (frame pertama untuk GIF) sebagai blob kedua.

   Gagal → tetap jadi lampiran biasa tanpa pratinjau. SVG tidak pernah dipratinjau.
5. **Transaksi singkat** lewat `mutation.Runner`:
   - `RequireWrite` dan kunci item;
   - cek ulang item, arsip, dan jumlah;
   - insert baris, aktivitas `attachment_added` (`{id, file_name}`);
   - emit `attachment.created` `{attachment, attachment_count}`.

   Bila transaksi gagal, kedua blob dihapus (best effort). Sisanya dibersihkan sweep.

Respons 201 `{attachment}`.

**DTO lampiran:** `{id, item_id, file_name, content_type, size_bytes, width, height, has_preview, uploader_user_id, created_at}`. URL diturunkan klien: `/api/attachments/{id}` dan `/api/attachments/{id}/thumb`.

**Baca dan hapus:**
- `GET /api/items/{id}/attachments` mengembalikan daftar. Panel memuatnya terpisah dan diperbarui oleh event. `FullDTO` tidak berubah.
- `DELETE /api/attachments/{id}` (penulis mana saja): baris dihapus dan dicatat di `deleted_attachments` dalam transaksi yang sama, aktivitas `attachment_removed`, event `attachment.deleted` `{id, item_id, attachment_count}`. Blob dihapus oleh sweep.
- Klien memperbarui `attachment_count` item dari payload event tanpa mengubah `version`.

**Penyajian** — `GET /api/attachments/{id}` dan `/thumb`:
- **Syarat:** sesi, `CanView` proyek lampiran, item tidak terhapus. Yang gagal → 404 `attachment_not_found` (tidak membocorkan keberadaan). Blob hilang → 404 yang sama, dicatat di log.
- **Header selalu:**
  - `Content-Type` hasil sniff (`image/jpeg` untuk thumb);
  - `Content-Disposition: attachment; filename="<ASCII aman>"; filename*=UTF-8''<percent-encoded>`;
  - `X-Content-Type-Options: nosniff`;
  - `Content-Security-Policy: sandbox; default-src 'none'`;
  - `Cross-Origin-Resource-Policy: same-origin`;
  - `Cache-Control: private, no-cache` (selalu revalidasi, sehingga akses yang dicabut langsung berlaku);
  - `ETag` dari sha256, dengan dukungan `Range` (`http.ServeContent`).
- `<img>` tetap bisa menampilkan respons `attachment`, jadi tidak ada mode inline.

**Halaman pemohon:** DTO publik di `api/internal/requester` tidak memuat lampiran atau `attachment_count`. Test mengunci daftar kunci JSON publik persis.

**Penghapusan item:** baris lampiran item dihapus (dan dicatat di `deleted_attachments`) di transaksi `delete` item. Blob disapu kemudian.

**Ruling:** lampiran task yang dihapus ikut dihapus permanen — alasan: tidak ada fitur pulihkan task terhapus, dan disk terbatas (±37 GB) — risiko: tidak ada jalan kembali selain backup.

**Sweep** (`attachment-sweep`):
- hapus blob yang tidak dirujuk `storage_key` **maupun** `thumb_key` baris mana pun. Syaratnya: tercatat di `deleted_attachments` lebih dari 24 jam lalu, atau tidak tercatat sama sekali dan `modTime` > 24 jam (`Walk` + cek batch ke DB). Baris `deleted_attachments` dihapus setelah blobnya hilang;
- hapus baris lampiran milik item yang terhapus lunak (menutup celah selama rollback ke api 1.1), lewat jalur yang sama sehingga tercatat di `deleted_attachments`;
- hapus file `tmp` > 24 jam.

Masa tenggang 24 jam menjaga backup (`deploy/backup.sh`: `pg_dump` lalu tar volume `uploads`) tetap konsisten.

**Deploy:**
- `client_max_body_size 25m` (nginx) sudah cukup. Caddy tanpa batas.
- README menambahkan bahwa lampiran ada di volume `uploads` (sudah di-backup).

**UI** (bagian "Lampiran" di panel, di bawah deskripsi):
- Area seret: "Seret file ke sini atau **pilih file** · maks. 20 MB per file."
- Seret file ke panel → overlay "Lepas untuk melampirkan".
- **Ruling (tempel):** tempel gambar di mana pun dalam panel, termasuk di editor, mengunggahnya sebagai lampiran (editor tidak menyisipkan gambar). Statusnya diumumkan di live region "Gambar ditambahkan sebagai lampiran." + tautan **Lihat lampiran**. Bila ditempel di editor komentar: "Gambar ditambahkan sebagai lampiran task, bukan di komentar." Alasan: gambar inline di dokumen TipTap butuh node baru, validasi `richtext`, dan risiko bocor ke email/halaman pemohon. Risiko: pengguna mengharapkan gambar di dalam teks; teks bantu menjelaskannya.
- Saat mengunggah (lewat `XMLHttpRequest` untuk progres): baris `role="progressbar"` "nama.png · Mengunggah… 45%" + **Batal**. Gagal: pesan server inline + **Coba lagi**.
- Memuat daftar: skeleton. Gagal: "Lampiran tidak bisa dimuat." + **Coba lagi**.
- Daftar:
  - gambar sebagai grid thumbnail (3 kolom di HP, 4 di desktop);
  - file lain sebagai baris (ikon, nama, ukuran "2,4 MB", pengunggah, waktu);
  - menu ⋯ berisi **Unduh** dan **Hapus** (dialog "Hapus lampiran "foo.png"?" — "Lampiran yang dihapus tidak bisa dikembalikan." — **Batal** / **Hapus**).
- Klik thumbnail membuka lightbox (`Dialog`) dengan gambar asli (`alt` = nama file), nama, **Unduh**, dan panah kiri/kanan antar-gambar.
- Kosong: hanya area seret.
- **HP:**
  - tombol "Tambah lampiran" 44 px membuka pemilih file (kamera diizinkan);
  - lightbox layar penuh, panah 44 px plus geser, pinch zoom.

### 5.7 Siklus dan burndown

**Tabel `cycles`** (0018): `id`, `project_id` (FK CASCADE), `name text` (1–80), `goal text NULL` (≤ 500), `start_date date`, `end_date date` (CHECK `end_date >= start_date`), `created_by`, `version bigint`, `created_at`, `updated_at`.

`work_items.cycle_id` FK `cycles(id)`. Satu task paling banyak di satu siklus.

**Aturan:**
- Siklus satu proyek tidak boleh bertumpuk tanggalnya. Dicek di Go di bawah kunci proyek → 409 `cycle_overlap` "Tanggal siklus bertumpuk dengan {nama}."
- Panjang 1–60 hari → 422 `invalid_cycle` "Siklus harus 1–60 hari."
- Keadaan diturunkan dari tanggal WIB (dihitung di Go), tanpa kolom status:
  - **Akan datang**: `start_date` > hari ini;
  - **Berjalan**: start ≤ hari ini ≤ end;
  - **Berakhir**: `end_date` < hari ini. Kata "Selesai" sengaja tidak dipakai supaya tidak tertukar dengan kategori status.

  "Siklus berjalan" paling banyak satu, karena tidak bertumpuk.
- Item intake tidak bisa masuk siklus (§5.5). Item arsip hanya-baca, tetapi tetap dihitung di siklusnya.

**Izin:** penulis mana saja (roadmap Ruling).

**API:**
- `POST /api/projects/{id}/cycles` `{name, goal?, start_date, end_date}`;
- `PATCH /api/cycles/{id}`;
- `DELETE /api/cycles/{id}`: lepas semua item (riwayat cakupan, `item.updated` per item, atau `project.resync` di atas 100 item, §5.0.5a), lalu hapus baris dan emit `cycle.deleted`;
- `POST /api/cycles/{id}/carry-over` `{to_cycle_id}`: memindah semua item **belum selesai** (kategori bukan `done`/`cancelled`) ke siklus tujuan yang belum berakhir (aturan operasi massal berlaku);
- `GET /api/cycles/{id}/burndown?metric=points|count`;
- `GET /api/projects/{id}/progress`: ringkasan per siklus dan modul untuk kartu daftar, termasuk item arsip.

Event `cycle.*` membawa DTO `{id, project_id, name, goal, start_date, end_date, version, created_at}`.

**Riwayat cakupan** — `item_scope_history`:
- Kolom: `id uuid`, `project_id` (FK CASCADE), `item_id` (FK CASCADE), `cycle_id uuid NULL` (**tanpa FK**, sama dengan alasan Ruling 1.1 untuk status), `estimate_points smallint NULL`, `removed boolean NOT NULL DEFAULT false`, `actor_user_id uuid NULL`, `source text CHECK IN ('create','patch','cycle_delete','carry_over','item_delete','intake_accept')`, `at timestamptz` (= `now()` awal transaksi).
- Index `(cycle_id)` dan `(item_id, at)`.
- Satu baris berisi **keadaan lengkap sesudah perubahan**. Ditulis oleh fungsi tunggal `items.RecordScope` setiap kali `cycle_id` atau `estimate_points` berubah, item dibuat dengan `cycle_id`, atau item dihapus lunak (`removed=true`). Ditulis di transaksi yang sama dengan event-nya.
- Tidak perlu backfill: siklus baru ada di 0018, sehingga keadaan awal tercatat saat item pertama kali masuk siklus.

**Algoritme burndown** (dihitung di Go per permintaan; data kecil):
- Hari D = `start_date`..`end_date` (tanggal WIB). Untuk hari d, T(d) = min(sekarang, d+1 pukul 00:00 WIB). Hari setelah hari ini bernilai `null`.
- Kandidat = item yang punya baris cakupan dengan `cycle_id` = siklus ini.
- Keadaan cakupan item pada T = baris cakupan terakhir dengan `at < T` (urut `at, id`). Item **dalam cakupan** bila `cycle_id` = siklus ini, `removed = false`, **dan** item tidak terhapus sebelum T (`deleted_at` NULL atau ≥ T). Syarat terakhir menutup jendela rollback ketika api 1.1 menghapus tanpa menulis baris cakupan. Bobot = 1 (metrik `count`) atau `COALESCE(estimate_points, 0)` (metrik `points`).
- Kategori item pada T = `to_category` baris `item_status_history` terakhir dengan `at < T`. **Selesai** = `done` atau `cancelled`.
- `scope(d)` = jumlah bobot item dalam cakupan. `remaining(d)` = jumlah bobot item dalam cakupan yang belum selesai.
- `ideal(i)` = `scope(hari 0) × (n−1−i)/(n−1)` untuk n hari, indeks i (n = 1 → `[scope]`).
- Respons: `{metric, days:[{date, scope, remaining, ideal}], current:{scope, remaining, done}}`. Metrik bawaan `points` bila ada item dalam cakupan yang punya poin, selain itu `count`.
- `current` dibaca pada min(sekarang, T(hari terakhir)). Untuk siklus yang sudah berakhir, `current` adalah keadaan di akhir hari terakhir, bukan keadaan sekarang. Ini juga berlaku untuk ringkasan `/progress`.
- Semua tanggal ("hari ini", batas hari) dihitung di Go dalam `Asia/Jakarta` (§3).

**Ruling:** Menunggu Konfirmasi dihitung **belum selesai**, Dibatalkan dihitung **selesai**. Garis ideal mulai dari cakupan di **akhir** hari pertama — alasan: kerja dianggap selesai saat pemohon setuju (sesuai alur), task batal tidak lagi tersisa, dan perencanaan pada hari pertama ikut dihitung — risiko: tim melihat garis turun lebih lambat karena 7 hari menunggu pemohon. Catatan di bawah grafik menjelaskannya.

Pemindahan task setelah siklus berakhir tidak mengubah hari yang sudah lewat, karena setiap hari dibaca pada T(d).

**UI:**
- `/p/[key]/cycles`:
  - grup **Berjalan** · **Akan datang** · **Berakhir** (yang terakhir dilipat, 10 terbaru);
  - kartu: "Sprint 12", "14–27 Des · sisa 4 hari", bilah progres "18 dari 30 poin selesai";
  - tombol **Buat siklus**;
  - kosong: "Belum ada siklus. Siklus (sprint) membantu tim fokus pada pekerjaan 1–2 minggu ke depan." + **Buat siklus**;
  - memuat: skeleton kartu. Gagal: "Siklus tidak bisa dimuat." + **Coba lagi**.
- **Dialog buat/ubah:** Nama (bawaan "Sprint {n}"), Mulai (bawaan hari ini), Selesai (bawaan mulai + 13 hari), Tujuan (opsional, "Apa yang ingin dicapai?"). Tombol **Simpan**. Error tumpuk tampil inline di bawah tanggal.
- `/p/[key]/cycles/[id]`:
  - header berisi nama, tanggal, keadaan, tujuan, dan menu ⋯ (Ubah, Hapus);
  - **ringkasan teks lebih dulu**, sebelum grafik: "Sisa 12 dari 30 poin · ideal hari ini 15";
  - **grafik burndown** SVG buatan sendiri, warna hanya lewat `var()` token:
    - Ideal: putus-putus `4 4`;
    - Total cakupan: garis tipis solid `--border-strong`;
    - Sisa: 2,5 px `--accent`;
    - label langsung di ujung garis (tanpa legenda terpisah) dan penanda vertikal "Hari ini";
  - toggle "Poin | Jumlah task";
  - tooltip per hari "Sen 15 Des · sisa 12 dari 30 poin", bisa digerakkan dengan keyboard (←/→ setelah grafik difokus) dan dengan ketukan;
  - tombol "Lihat sebagai tabel": tabel dengan `<caption>`, kolom Tanggal · Cakupan · Sisa · Ideal (juga sebagai alternatif aksesibel);
  - keadaan grafik:
    - "Belum ada task di siklus ini.";
    - "Grafik mulai terisi pada 14 Des." (siklus akan datang);
    - "Grafik tidak bisa dimuat." + **Coba lagi**;
  - catatan kecil "Task di Menunggu Konfirmasi dihitung belum selesai.";
  - di bawahnya Daftar task siklus (komponen `ListView` dengan filter `cycle_ids:[id]`, input cepat mengisi `cycle_id`) dan tombol **Tambah task** (pemilih banyak task dari papan).
- **Siklus berakhir** dengan sisa task: banner "Siklus ini sudah berakhir. 5 task belum selesai." + **Pindahkan ke…** (select siklus akan datang atau berjalan) dan dialog konfirmasi.
- **Hapus:** "Hapus siklus {nama}?" — "Task di dalamnya tidak dihapus, hanya dilepas dari siklus." — **Batal** / **Hapus siklus**.
- Panel task: select "Siklus (sprint)" dengan pilihan "Tanpa siklus", siklus berjalan, dan siklus akan datang. Siklus berakhir tidak ditawarkan, kecuali siklus item itu sendiri, yang tetap tampil sebagai pilihan nonaktif "Sprint 11 (berakhir)".
- Papan: filter "Siklus" (§5.9).
- **HP:** kartu satu kolom, grafik selebar layar (tinggi 200 px, label sumbu x dijarangkan), tabel bisa digeser.

### 5.8 Modul

**Tabel `modules`** (0019): `id`, `project_id`, `name` (1–80, unik tanpa peka huruf besar per proyek → 409 `module_name_taken` "Nama modul sudah dipakai."), `description text NULL` (teks polos ≤ 2000), `lead_user_id uuid NULL` (harus anggota yang bisa melihat proyek → 422 `invalid_module`), `start_date`/`target_date date NULL`, `version`, `created_by`, timestamps.

Tabel `work_item_modules (item_id, module_id)` PK, dengan index `(module_id)`.

**Ruling:** modul tanpa kolom status. Progres dihitung dari task — alasan: status modul manual ala Plane jarang dirawat dan menambah satu konsep — risiko: tidak ada cara menandai modul "ditunda" selain di deskripsi.

**Izin dan API:**
- Penulis mana saja.
- `POST /api/projects/{id}/modules`, `PATCH /api/modules/{id}`, `DELETE /api/modules/{id}`.
- Keanggotaan diatur lewat `module_ids` pada PATCH/POST item: aktivitas `module_added`/`module_removed` dan `item.updated`.
- Hapus modul menghapus barisnya tanpa menaikkan versi item dan emit `module.deleted`. Klien membuang id itu dari `module_ids` semua item, sama persis dengan pola `label.deleted` di `ProjectSync`.

**UI:**
- `/p/[key]/modules`:
  - kartu berisi nama, penanggung jawab (avatar), target "Target 20 Jan", dan progres "68% · 34 dari 50 task" (definisi progres: Fase 3 §5.5);
  - tombol **Buat modul**;
  - kosong: "Belum ada modul. Kelompokkan task per fitur atau bagian aplikasi.";
  - memuat: skeleton kartu. Gagal: "Modul tidak bisa dimuat." + **Coba lagi**.
- **Dialog:** Nama, Deskripsi, Penanggung jawab, Mulai, Target.
- **Detail:** header, progres (task dan poin), Daftar task modul dengan input cepat yang mengisi `module_ids`.
- **Hapus:** "Hapus modul {nama}?" — "Task tidak ikut terhapus." — **Batal** / **Hapus modul**.
- Panel task: multi-select "Modul". Kartu tidak menampilkan modul (supaya tidak ramai); Daftar mendapat kolom opsional "Modul".

### 5.9 Format filter diperluas, view tersimpan, evaluator Go (butir d)

**Format.** Tetap `"v":1`, karena tidak ada arti v1 yang berubah. Semua field baru opsional, dan field yang tidak ada atau kosong berarti tidak memfilter. Aturan v1 tetap: AND antar-field, OR di dalam field.

```
{"v":1,"filters":{
  "assignee_ids":[], "label_ids":[], "type":[], "priority":[], "q":"",       // v1, tidak berubah
  "status_ids":[],          // id status
  "categories":[],          // kategori status
  "cycle_ids":[],           // uuid | "current" | "none"
  "module_ids":[],          // uuid | "none"; cocok bila salah satu modul item ada di daftar
  "due":   {"preset":"overdue"|"today"|"this_week"|"none"} | {"from":"YYYY-MM-DD","to":"YYYY-MM-DD"},
  "start": {"preset":"today"|"this_week"|"none"} | {"from":…,"to":…},
  "requester": "with" | "without",
  "intake_states": []       // "pending" | "snoozed" | "declined"
}}
```

**Semantik:**
- `overdue` = tenggat < hari ini (WIB) dan kategori bukan `done`/`cancelled`.
- `this_week` = Senin–Minggu minggu ini (WIB).
- Rentang inklusif. Salah satu sisi boleh kosong. Item tanpa tanggal tidak cocok dengan rentang.
- `"current"` = siklus berjalan. Bila tidak ada siklus berjalan, nilai itu tidak cocok dengan apa pun.
- `requester: "with"` = ada email pemohon.
- `intake_states` kosong = hanya item di papan. Isi = item dengan `intake_state` di daftar (dipakai halaman Intake; papan tidak menawarkannya).
- Id yang sudah tidak ada (label atau status terhapus) tidak cocok dengan apa pun. UI menampilkannya sebagai chip "Label terhapus" yang bisa dibuang.

**Pemetaan URL** (melengkapi `filterFromSearch`/`filterToSearch` di `web/src/lib/filter.ts`): `status=`, `category=`, `cycle=current,<uuid>,none`, `module=`, `due=overdue|today|this_week|none|2026-12-01..2026-12-31`, `start=…`, `requester=with|without`, `sv=<savedViewId>`.

**Kompatibilitas:** evaluator mengabaikan field yang tidak dikenal (spec dari versi lebih baru tetap aman, hanya kurang tersaring). Validator saat menyimpan menolak field yang tidak dikenal. `v` hanya naik kalau arti field yang sudah ada berubah.

**Evaluator Go** — paket baru `internal/filter`:
- `Parse(raw []byte) (Spec, error)`: ketat; nilai tidak sah → 422 `invalid_filter` "Filter tidak valid.";
- `Validate(ctx, q, projectID, Spec) error`: id harus ada di proyek saat disimpan;
- `Match(item items.DTO, s Spec, c Ctx) bool`;
- `Ctx{MeID uuid.UUID; Today` (tanggal WIB)`; CurrentCycleID *uuid.UUID; Category map[uuid.UUID]string}`.

`Match` murni dan sama perilakunya dengan `matches()` di web.

**Paritas web dan Go** dijaga lewat berkas vektor bersama `api/internal/filter/testdata/cases.json` (`{item, spec, ctx, want}`, minimal 60 kasus termasuk batas WIB). Test Go dan Vitest (`web/src/lib/filter.test.ts` membaca berkas itu) sama-sama harus lulus.

Di Fase 2, server memakai `Parse`/`Validate` pada setiap penulisan view. `Match` dipakai di test paritas sekarang, lalu oleh API token, webhook, dan analytics Fase 3.

**Ruling:** evaluator Go dibuat sekarang walaupun pemakai produksinya baru ada di Fase 3 — alasan: dua implementasi yang dibuat terpisah waktunya cenderung berbeda perilaku, dan vektor bersama mengunci perilakunya selagi format masih segar — risiko: kode tanpa pemakai produksi selama satu fase.

**Tabel `saved_views`** (0020):
- Kolom: `id`, `project_id` (FK CASCADE), `scope text CHECK IN ('personal','shared')`, `owner_user_id` (FK `users` CASCADE; untuk view bersama = pembuat), `name` (1–60), `filter jsonb`, `layout text CHECK IN ('board','list')`, `sort jsonb NULL` (`{key,dir}` urutan Daftar), `version`, `created_at`, `updated_at`, `updated_by`.
- Index unik parsial `(project_id, owner_user_id, lower(name)) WHERE scope='personal'` dan `(project_id, lower(name)) WHERE scope='shared'` → 409 `view_name_taken` "Nama tampilan sudah dipakai."
- Maksimal 50 view pribadi per user per proyek dan 50 view bersama per proyek → 409 `too_many_views` "Maksimal 50 tampilan."
  - Batas view bersama dicek di bawah kunci proyek.
  - Batas view pribadi dicek di bawah `pg_advisory_xact_lock` per (proyek, pemilik), dengan kunci dari rentang `0x706d_00xx` di `jobs/prune.go`.

**Ruling:** `scope` tidak bisa diubah. "Bagikan" membuat salinan bersama — alasan: perpindahan scope melintasi dua jalur sinkron dan dua aturan izin — risiko: ada dua salinan sampai pemilik menghapus yang pribadi.

**API:**
- `GET /api/projects/{id}/views?scope=personal`: view pribadi milik sendiri. View bersama ada di snapshot.
- `POST /api/projects/{id}/views` `{name, scope, filter, layout, sort?}`.
- `PATCH /api/views/{id}`.
- `DELETE /api/views/{id}`.

**Izin dan sinkron:**
- View bersama: penulis mana saja, `RequireWrite`, event `view.*`.
- View pribadi: hanya pemilik dan hanya selama ia masih bisa melihat proyek (selain itu 404 `view_not_found`). Tanpa kunci proyek dan tanpa event proyek. Setelah commit, `Hub.PublishUser(owner, {"type":"views_changed","project_id"})` menyegarkan tab lain milik pemilik (invalidasi query TanStack). Frame bisa hilang saat socket putus, jadi web juga **mengambil ulang view pribadi setiap kali WebSocket tersambung kembali**.

**UI:**
- Dropdown **Tampilan** di ujung kiri toolbar (§5.4) berisi:
  - "Semua task" (bawaan);
  - grup "Tampilan bersama" (ikon `Users`);
  - grup "Tampilan saya" (ikon `User`);
  - "Simpan tampilan…".

  Kosong: "Belum ada tampilan tersimpan."
- Tiap baris view punya menu ⋯: **Ganti nama** · **Bagikan ke tim (buat salinan)** (hanya view pribadi) · **Hapus**.
- Memilih view mengisi parameter URL dari spec, ditambah `sv=<id>`, `view=` (layout), dan urutan.
- Bila filter, urutan, atau Papan/Daftar diubah setelah memilih view, nama view diberi chip "Diubah" dengan aksi:
  - **Simpan perubahan** (pemilik untuk view pribadi; penulis mana saja untuk view bersama, dengan catatan "Perubahan berlaku untuk semua anggota.");
  - **Simpan sebagai tampilan baru**;
  - **Kembalikan**.
- **Dialog Simpan:** Nama + sakelar "Bagikan ke semua anggota proyek" (bawaan mati) + **Simpan**.
- **Hapus:** "Hapus tampilan {nama}?" + untuk view bersama "Tampilan ini hilang untuk semua anggota." Bila view yang sedang dipakai dihapus orang lain: kembali ke "Semua task" dengan pemberitahuan inline "Tampilan ini sudah dihapus."
- Field filter baru dan penempatannya per lebar layar mengikuti §5.4:
  - **Status**;
  - **Siklus** ("Siklus berjalan", daftar siklus, "Tanpa siklus");
  - **Modul**;
  - **Tenggat** (preset + rentang);
  - **Tanggal mulai**;
  - **Pemohon** ("Ada pemohon" / "Tanpa pemohon").
- **HP:** semua field ada di sheet filter 1.1. "Tampilan: Semua task ▾" berada di baris paling atas sheet.

### 5.10 Pencarian full-text dan lookup

**Verifikasi dulu (tugas pertama blok J; baca saja):**
- `SELECT cfgname FROM pg_ts_config WHERE cfgname = 'indonesian'`;
- `SELECT name FROM pg_available_extensions WHERE name = 'pg_trgm'`.

Keduanya dijalankan di Postgres dev (`postgres:17-alpine`, image yang sama dengan produksi). Test Go mengunci hasilnya.

**Sudah diverifikasi controller (2026-12-11, container `pm-app-dev-postgres-1`, `postgres:17-alpine`):** `indonesian` ada dan berfungsi (`to_tsvector('indonesian','pekerjaan diperbaiki menyelesaikan')` → `'baik':2 'kerja':1 'selesai':3`); `pg_trgm` 1.6 tersedia (juga `unaccent` 1.1). Jadi deskripsi dan komentar memakai `indonesian`; test Go tetap mengunci keberadaannya.

**Ruling:**
- Judul dan kunci memakai `simple` + trigram (roadmap).
- Deskripsi dan komentar memakai `indonesian`, yang sudah terbukti ada. Seandainya image berubah dan konfigurasi itu hilang, semuanya kembali ke `simple` tanpa perubahan desain lain; test Go yang mengunci keberadaannya akan gagal lebih dulu.

Alasan: stemming membantu kata berimbuhan di teks panjang, dan pemeriksaan ini murah. Risikonya: istilah Inggris di deskripsi ikut di-stem; dampaknya kecil karena query di-stem dengan cara yang sama.

**Kolom** (0022):
- `work_items.search_vec tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('<cfg>', description_text), 'C')) STORED` + GIN;
- `comments.search_vec` dari `body_text` + GIN;
- `CREATE INDEX … ON work_items USING gin (title gin_trgm_ops)`.

**Endpoint** `GET /api/search?q=&project_id=&scope=active|archived|intake&limit=`:
- `q`: dipangkas, 1–200 karakter, selain itu 422 `invalid_query` "Kata kunci terlalu panjang."
- `limit` ≤ 50, bawaan 20.
- **Visibilitas:** `JOIN pm_visible_project_ids($user) v ON v.project_id = w.project_id` di query yang sama. `project_id` opsional untuk mempersempit, tidak pernah memperluas.
- **Scope:**
  - `active` (bawaan): item tidak terhapus, tidak diarsipkan, di papan, dan proyek tidak diarsipkan;
  - `archived`: item arsip, plus item di proyek arsip;
  - `intake`: `intake_state` pending/snoozed/declined.
- **Pencocokan, dalam satu query:**
  1. Kunci persis: `q` cocok `^[A-Za-z][A-Za-z0-9]{1,9}-\d+$` → `(projects.key, number)`. Angka saja → `number` di proyek mana pun yang terlihat (atau di `project_id`).
  2. `search_vec @@ tsq`. `tsq` dibangun di Go dari token huruf dan angka (operator tsquery dibuang), digabung AND, token terakhir diberi `:*` untuk prefix.
  3. `title ILIKE '%' || q || '%'` (trigram, bila `q` ≥ 3 karakter; `%`/`_` di-escape).
  4. Komentar: `comments.search_vec @@ tsq`, komentar tidak terhapus, item memenuhi scope.
- **Bentuk query:** setiap cabang pencocokan (kunci, `search_vec`, trigram judul, komentar) adalah cabang `UNION ALL` yang **dibatasi sendiri-sendiri** (`LIMIT` ±limit×2), lalu didedup per item dan diberi peringkat di luar. Bentuk ini menghindari satu `OR` besar yang memaksa seq scan.
- **Peringkat:** kunci persis, lalu awalan judul, lalu `ts_rank` (judul berbobot A), lalu `updated_at DESC`.
- **Respons** `{results:[{item: DTO ringkas, project:{id,key,name,emoji}, match:"key"|"title"|"description"|"comment", snippet:[{text, hit}]|null}]}`.
  - Cuplikan dibuat `ts_headline` hanya untuk baris yang dikembalikan, dengan penanda `\u0001`/`\u0002` yang dipecah Go menjadi segmen.
  - **Tidak pernah HTML**, jadi web merender teks biasa dengan `<mark>`.
  - Cuplikan komentar hanya dari komentar di item yang lolos visibilitas yang sama.

**Lookup:** `GET /api/items/lookup?key=BIL-142` → `FullDTO` + `project`, untuk item terlihat apa pun keadaannya (arsip, intake). Kalau tidak ada atau tidak terlihat → 404 `item_not_found`, dan panel menampilkan "Task tidak ditemukan." Dipakai panel (`?item=` yang tidak ada di store), notifikasi, palette ("Terakhir dibuka"), dan relasi. Hasilnya disimpan di cache terpisah dari store `ProjectSync` (§5.0.5).

**Daftar notifikasi:** `ListNotifications` dan `CountUnreadNotifications` (`notify.sql`) diganti memakai `pm_visible_project_ids`.

**Target:** p95 server `/api/search` < 100 ms pada data uji 10.000 item + 30.000 komentar, sehingga total palette < 300 ms (§8).

### 5.11 Palette Ctrl+K, shortcut, dan bantuan `?`

**Membuka:**
- Ctrl+K / ⌘K dari mana saja, termasuk dari dalam editor. Pintasan ini menimpa pintasan tautan TipTap, dan `preventDefault` menutup aksi bawaan browser.
- **Desktop:** tombol "Cari… Ctrl K" di bagian atas sidebar (ikon `Search`, aria-label "Cari atau jalankan perintah"). Tidak ada header desktop global.
- **HP:** tombol cari 44 px di bilah atas, palette tampil sebagai sheet layar penuh.
- **Fokus kembali** saat palette ditutup:
  - ke elemen yang fokus sebelumnya;
  - ke `[data-panel-heading]` bila palette membuka task;
  - ke panel setelah dialog yang dibuka dari perintah palette ditutup.

**Isi:**
- Input "Cari task, proyek, atau perintah…".
- **Tanpa kata kunci:** "Terakhir dibuka" (5 task terakhir) dan "Perintah".
  - `localStorage` per user hanya menyimpan **kunci** task, bukan judul.
  - Saat palette dibuka, kunci di-resolve lewat lookup. Yang 404 dibuang, sehingga judul task privat yang sudah tidak boleh dilihat tidak pernah tampil.
- **Dengan kata kunci:**
  - "Task": hasil lokal instan dari store proyek yang terbuka (kunci/judul), lalu digabung hasil server dengan debounce 100 ms, maksimal 20;
  - "Proyek";
  - "Tampilan";
  - "Perintah".
- Awalan `>` hanya menampilkan perintah.
- Baris task: emoji tipe, kunci, judul (bagian cocok ditandai), chip proyek dan status. Untuk cocokan deskripsi atau komentar ada baris kedua "di komentar: …cuplikan…".
- Baris terakhir "Cari di arsip: "{q}"" menjalankan `scope=archived`.
- Keadaan:
  - "Mencari…" (setelah 150 ms);
  - "Tidak ada yang cocok dengan "{q}".";
  - "Pencarian gagal. Coba lagi."
- Footer desktop: "↑↓ pilih · Enter buka · Esc tutup".
- **Aksesibilitas:**
  - pola combobox + listbox dengan `aria-activedescendant`;
  - setiap grup memakai `role="group"` + `aria-labelledby`;
  - **satu** live region ber-debounce mengumumkan "Mencari…" lalu "8 hasil".

**Perintah:**
- Selalu ada:
  - Buat task baru (N);
  - Ke Papan (G lalu B) / Ke Daftar (G lalu L);
  - Ke Siklus (G lalu C);
  - Ke Modul (G lalu M);
  - Ke Intake (G lalu T);
  - Ke Arsip (G lalu A);
  - Buka Inbox (G lalu I);
  - Ganti tema (Terang/Gelap/Sistem);
  - Pintasan keyboard (?).
- Saat panel task terbuka:
  - Ubah status… (S);
  - Tugaskan ke… (A);
  - Tugaskan ke saya (I);
  - Ubah prioritas… (P);
  - Ubah label… (L);
  - Pindah ke siklus…;
  - Salin tautan task;
  - Arsipkan task (bila berkategori Selesai/Dibatalkan, bukan intake, tanpa sub-task terbuka);
  - Hapus task.
- Perintah bertingkat ("Ubah status…") membuka daftar di dalam palette dengan remah "Ubah status ›". Backspace pada input kosong, atau **Esc**, naik satu tingkat. Esc di tingkat teratas menutup palette.
- Perintah memakai hook mutasi yang sudah ada (`useMoveItem`, `useItemPatch`), jadi alur dialog Menunggu Konfirmasi, Batalkan, dan Tutup tanpa konfirmasi tetap muncul.

**Shortcut:**
- Satu fungsi `isShortcutBlocked()` dipakai semua shortcut satu tombol. Shortcut diblokir bila:
  - fokus ada di `input`/`textarea`/`select`/`contenteditable`;
  - dialog **selain** panel task terbuka.

  Dialog panel task tidak memblokir. Ini menggantikan cek di `useNewTaskHotkey` (`QuickAdd.tsx`) yang sekarang berhenti bila ada `[role=dialog]` apa pun.
- `N` saat panel terbuka: panel ditutup (lewat alur draf yang ada), lalu fokus ke input cepat. Di `/intake`, `N` memfokus "Catat permintaan…".
- Urutan `G` lalu tombol berlaku dalam 1 detik, dan **tombol kedua ditelan**: `G A` tidak pernah juga memicu `A`.
- `Esc` dan Ctrl+K selalu aktif.
- `/` memfokus kotak cari filter. Di halaman tanpa bar filter (Siklus, Modul), `/` membuka palette.
- `?` dicocokkan lewat `e.key === "?"` (bukan kode tombol), sehingga bekerja di semua tata letak keyboard.
- Target shortcut task adalah panel yang terbuka, **bukan** kartu yang sedang disorot kursor.

**Ruling:** pengaturan "Pintasan satu tombol" di Pengaturan (bawaan aktif, per perangkat, `localStorage`) — alasan: memenuhi WCAG 2.1.4 dan mencegah salah tekan bagi pengguna pembaca layar — risiko: tidak ada.

**Overlay `?`:** `Dialog` dengan judul "Pintasan keyboard" dan grup Umum · Navigasi (G lalu …) · Task yang terbuka. Tombol ditampilkan sebagai `<kbd>`; di Mac ⌘, selain itu Ctrl. Ada catatan "Ctrl K selalu membuka palet, juga di dalam editor." dan tautan ke pengaturan pintasan.

## 6. Keputusan sebelumnya yang tetap berlaku

- **Roadmap (atas nama pemilik):**
  - status hanya oleh admin; siklus, modul, dan view bersama oleh semua penulis;
  - sub-task satu tingkat dalam proyek yang sama;
  - relasi hanya di proyek yang sama (`blocks`, `duplicate_of`, `relates_to`);
  - lampiran 20 MB, tanpa kuota, pratinjau raster saja;
  - arsip manual + otomatis yang mati secara bawaan;
  - intake sebagai `work_items.intake_state`;
  - FTS `simple` + trigram, `indonesian` bila terbukti ada;
  - burndown per hari WIB.
- **Desain 1.1:**
  - riwayat status tanpa FK, dengan salinan nama dan kategori;
  - gerbang protokol (server lebih tinggi → bilah "Versi baru…");
  - format filter v1 dan evaluasi di klien;
  - helper mutasi tunggal;
  - satu aturan visibilitas (Fase 2 menambah bentuk set-returning, aturannya tetap sama);
  - DTO ringkas tanpa deskripsi;
  - snapshot dan event tetap tanpa deskripsi.
- **Spec:** satu pintu status (§8.3), lampiran `attachment` + `nosniff` (§8.5), pemohon hanya melihat judul, catatan, status, dan komentar yang dikirim (§6.3, §8.3).

## 7. Diserahkan ke builder

- Pembagian blok menjadi task dan urutan di dalam blok, selama nomor migrasi tetap seperti §5.0.2 dan tiap task bisa direview sendiri.
- Pustaka palette (`cmdk` disarankan, di atas Radix Dialog) atau implementasi sendiri, selama pola ARIA combobox terpenuhi.
- Pustaka skala gambar untuk thumbnail (`golang.org/x/image/draw`, decoder `golang.org/x/image/webp`), kualitas JPEG, dan batas memori decode.
- Gambar grafik burndown (SVG sendiri disarankan; tanpa pustaka chart besar). Warna garis diambil dari token yang ada dan lulus AA.
- Bentuk tipe baris ramping internal di `items` dan nama query sqlc baru.
- Algoritme dedup dan peringkat pencarian di dalam aturan §5.10, dan bobot `ts_rank`.
- Angka backoff dan ukuran batch job, selama batasnya tertulis di doc comment.
- Seed data uji 10.000 item (skrip di `scripts/` atau test Go). Seed tidak pernah dijalankan ke DB produksi.
- Di HP, pilihan antara mini-nav lengket dan melipat semua bagian di bawah Deskripsi (§5.2), dicek UI Designer.
- Ukuran semaphore decode gambar dan batas waktunya (§5.6).
- Kunci advisory untuk batas view pribadi (§5.9), selama diambil dari rentang yang terdaftar di `jobs/prune.go`.

**Yang tidak diserahkan** (sudah diputuskan): ambang operasi massal 100 item (§5.0.5a), bentuk `pm_visible_project_ids` (§3), satu definisi `reason` (§5.0.5), dan respons aksi arsip/intake tanpa DTO (§5.0.5).

## 8. Kriteria selesai Fase 2

**Kriteria terukur dari roadmap:**
- **Sprint 2 minggu dengan data uji, burndown = hitungan manual.** Test Go dengan linimasa buatan tangan berisi 12 task dalam 14 hari. Linimasa mencakup:
  - task ditambah di tengah siklus dan dilepas;
  - poin diubah;
  - task ke Menunggu Konfirmasi, lalu Done oleh pemohon;
  - "belum sesuai" kembali ke In Progress;
  - task dibatalkan, dihapus, dan diarsipkan;
  - task dihapus **tanpa** baris cakupan (meniru api 1.1 saat rollback);
  - task masuk dari Intake dengan siklus (`intake_accept`);
  - perubahan pukul 23:59 dan 00:01 WIB;
  - task dipindah setelah siklus berakhir, dan `current` siklus berakhir tetap keadaan hari terakhirnya.

  Seri `scope`/`remaining`/`ideal` untuk kedua metrik harus sama persis dengan tabel yang ditulis tangan di test. E2E: membuat siklus 14 hari, menambah task, menyelesaikan sebagian; angka "hari ini" di grafik dan tabel sama dengan hitungan dari layar papan.
- **Ctrl+K < 300 ms di 10.000 item:**
  - p95 server `/api/search` < 100 ms untuk 50 query representatif pada seed 10.000 item + 30.000 komentar (dilaporkan, termasuk EXPLAIN);
  - E2E Playwright: dari ketikan terakhir sampai hasil server tampil < 300 ms, termasuk debounce.
- **Tidak bocor:**
  - test Go matriks pada `/api/search` (semua scope), `/api/items/lookup`, cuplikan komentar, `/api/attachments/{id}`, `/thumb`, dan daftar notifikasi;
  - matriksnya: proyek publik/privat × anggota/non-anggota × admin anggota/admin bukan anggota × anggota yang baru dikeluarkan × proyek yang baru diubah jadi privat;
  - test kesetaraan `pm_visible_project_ids` dengan `pm_can_view_project`;
  - test EXPLAIN bahwa fungsi itu di-inline: tanpa `Function Scan`, tanpa `ProjectSet`, dan `project_members` muncul di rencana;
  - E2E bahwa palette user non-anggota tidak menampilkan task proyek privat.
- **E2E pemohon tetap lulus** setelah status ditambah, diganti nama, diurutkan ulang, dan dihapus (termasuk menghapus satu dari dua status Done, dan mencoba menghapus status Menunggu Konfirmasi yang punya konfirmasi berjalan → ditolak).
- **Lampiran:**
  - test Go: header `Content-Disposition: attachment`, `nosniff`, dan `CSP sandbox` pada file biasa, SVG, HTML yang menyamar `.png`, dan thumbnail;
  - batas 20 MB → 413 tanpa baris dan tanpa blob;
  - tidak ada kunci lampiran di DTO pemohon;
  - sweep menghapus blob yatim > 24 jam dan membiarkan yang dirujuk.
- **Sinkron < 1 detik antar-browser:** E2E dua konteks untuk status (tambah/ganti nama/urutkan/hapus), relasi, sub-task, lampiran, arsip dan pulihkan, intake (buat/terima/tolak/tunda), siklus, modul, view bersama, dan view pribadi antar-tab pemilik yang sama.
- **Semua suite hijau** (`make test-api`, `make test-web`, `make e2e`). Reality Checker lulus.

**Tambahan dari desain ini:**
- **Tab lama:** unit test `ProjectSync` versi protokol 2 (bundle 1.1) yang diberi rekaman event Fase 2. Hasil yang diharapkan:
  - tidak ada error;
  - item arsip dan intake tidak pernah tampil;
  - item yang dipulihkan atau diterima muncul;
  - seq terus maju.

  E2E: tab dengan protokol 2 menampilkan bilah "Versi baru…".
- **Respons dan echo:** unit test `ProjectSync` untuk arsip → pulihkan, terima intake, respons datang sebelum echo, dan echo datang sebelum respons. Tidak ada DTO arsip/intake yang masuk `base.items`; versi envelope = versi sesudah aksi. Web baru tidak menampilkan toast untuk `reason:"archived"` dan aktor sistem.
- **Operasi massal:** test Go untuk `ReassignStatus`, arsip satu kolom, `auto-archive`, `carry-over`, dan hapus siklus. Dengan 101 item: tepat satu `project.resync`, tanpa event per item, dan riwayat/aktivitas per item tetap ada. Dengan 100 item: event per item.
- **Arsip:**
  - 409 `has_open_subtasks`, dan bulk/otomatis melewati induk seperti itu dengan jumlah yang dilaporkan;
  - item intake tidak pernah diarsipkan;
  - item yang dipulihkan (termasuk lewat Urungkan) tidak diarsipkan ulang oleh job sebelum N hari sejak `unarchived_at`;
  - gerbang arsip/intake tidak pernah membuat gerakan pemohon/sistem `ErrStale`;
  - langkah rekonsiliasi memulihkan item arsip yang kategorinya terbuka.
- **Migrasi 0014:** DB uji dengan nama status ganda dimigrasi tanpa error dan namanya menjadi "… 2".
- **Rollback** (prasyarat: **Fase 1.1 Task 15** sudah di-merge dan ter-deploy, sehingga image 1.1 start pada DB yang lebih baru):
  - `TestMigrateUpDownUp` hijau sampai 0022;
  - image api `feat/fase-1-1` dijalankan terhadap salinan DB yang sudah 0022, lalu `deploy/smoke.sh`, login, buka papan, dan pindah kartu berhasil (dilakukan Reality Checker, hasil dilaporkan).
- **Satu pintu status:** test Go yang memindai `api/internal/db/queries/*.sql` dan memastikan satu-satunya `UPDATE work_items` yang menulis `status_id` adalah `MoveItemStatus` di `workflow.sql`. `ReassignStatus` juga memakainya, termasuk untuk item terhapus lunak.
- **Snapshot:** test bahwa query snapshot dan `GetItem` tidak membaca `description`. Ukuran snapshot 1.200 kartu dilaporkan sebelum dan sesudah Fase 2 (field baru tidak boleh menambah > 15%).
- **Paritas filter:** vektor `cases.json` lulus di Go dan Vitest.
- **Intake:** test bahwa item intake tidak ada di snapshot `items`, pencarian `active`, siklus, dan burndown.
- **Shortcut:**
  - tidak terpicu di input/editor;
  - aktif saat panel task terbuka;
  - `G A` tidak memicu `A`;
  - `N` dengan panel terbuka menutup panel lalu memfokus input cepat;
  - bisa dimatikan;
  - overlay `?` lulus pemeriksaan axe.
- **Palette:** fokus kembali ke tempat yang benar; "Terakhir dibuka" tidak menampilkan task yang sudah tidak terlihat (kunci 404 dibuang); Esc di daftar bertingkat naik satu tingkat.
- **Keadaan UI:** setiap halaman dan daftar baru (Status, Arsip, Intake, Siklus, Modul, daftar Lampiran, grafik burndown) punya keadaan memuat, kosong, dan gagal dengan copy di §5. Dicek UI Designer di lebar 390, 1024, dan 1440 px. Tata letak header §5.4 dicek di 768–1279 px dan ≥ 1280 px.
- **Lampiran:** sweep menghormati `deleted_attachments` (masa tenggang 24 jam) dan `thumb_key`. Respons memakai `Cache-Control: private, no-cache` + `ETag`.
- **Review:** UI Designer untuk setiap halaman dan dialog baru (desktop dan 390 px). Application Security Engineer untuk lampiran, pencarian, lookup, dan view pribadi. Code Reviewer per task.
- `deploy/README.md` mendapat bagian "Update ke Fase 2":
  - muat ulang tab;
  - urutan rollback (web dulu);
  - rollback api hanya ke image 1.1 yang sudah memuat Task 15; rollback ke image Fase 1 butuh restore backup;
  - lampiran di volume `uploads`;
  - degradasi yang diterima saat rollback api, dan rekonsiliasi saat maju lagi.
