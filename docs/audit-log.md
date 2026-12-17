# Log audit

Catatan siapa melakukan apa, untuk admin. Tabel `audit_events` (migrasi 0036), dibaca di
**Pengaturan > Audit** (hanya admin). Disimpan 12 bulan.

## Yang dicatat

Setiap baris ditulis **di dalam transaksi aksinya** (`audit.Log(ctx, tx, ...)`): aksi yang dibatalkan
(rollback) tidak meninggalkan baris, aksi yang berhasil selalu punya baris.

| Kelompok | Aksi |
|---|---|
| Masuk dan password | `auth.login_ok`, `auth.login_failed` (email yang dicoba, alasan: salah password / tidak dikenal / dinonaktifkan / dibatasi laju; tidak pernah passwordnya), `auth.logout`, `auth.password_reset_requested`, `auth.password_reset_done`, `auth.password_changed` (CLI `admin reset-password`) |
| Anggota | `member.invite_created`, `member.invite_accepted`, `member.role_changed`, `member.deactivated`, `member.reactivated` (CLI), `member.admin_created` (CLI) |
| Token API | `token.created`, `token.revoked` (oleh pemilik atau admin), `token.revoked_all` (CLI `revoke-tokens`, `after-restore --revoke-tokens`) |
| Webhook | `webhook.created`, `.updated`, `.paused`, `.resumed`, `.secret_rotated`, `.deleted` (yang dicatat: host URL, tidak pernah URL penuh atau rahasia) |
| Tautan publik | `share.page_on`, `share.page_off`, `share.task_on`, `share.task_off` |
| Stakeholder | `stakeholder.added`, `.changed`, `.deleted`, `.imported` (hanya jumlah) |
| Proyek | `project.created`, `.renamed`, `.archived`, `.unarchived`, `.settings_changed` (nama pengaturan), `.member_added`, `.member_removed` |
| Halaman | `page.deleted`, `page.restored`, `page.purged` (job: jumlah halaman yang dihapus permanen dari sampah) |
| Task | `task.deleted`, `task.bulk_archived` ("Arsipkan semua di kolom ini") |
| Impor | `import.done` (sumber: Jira, Linear, Trello; jumlah task, komentar, dilewati) |
| Admin CLI | `admin.after_restore` |
| Log sendiri | `audit.viewed`, `audit.exported` (paling banyak satu per sesi per menit) |

Tidak ada rute hapus proyek di aplikasi, jadi tidak ada `project.deleted`. Arsip otomatis (job) tidak
dicatat di sini; tiap task mencatatnya sendiri di riwayatnya.

Riwayat per task (`activities`: status, penanggung jawab, komentar, arsip, konfirmasi pemohon, dst.)
tidak disalin. Penampil membacanya langsung (UNION, hanya baca) sebagai aksi `task.<jenis>`.
Isi `data` aktivitas tidak pernah ditampilkan.

## Yang tidak pernah dicatat

Password, token (sesi, API, undangan, atur ulang, pemohon), rahasia webhook, isi email, teks komentar,
deskripsi. Kolom `data` hanya berisi id, nama atau judul saat itu, dan jumlah; `audit.Log` membuang
kunci yang tidak ada di daftar putih (`allowedData`), nilai yang bukan teks pendek/angka/bool, dan
memotong teks pada 120 karakter. IP klien (`actor_ip`) hanya untuk aksi `auth.*` (dipaksa oleh
constraint tabel). Email yang dicoba saat gagal masuk hanya disimpan bila berbentuk alamat email
(supaya password yang salah ketik di kolom email tidak tersimpan).

## Append-only dan retensi

- Trigger `audit_events_no_change` menolak `UPDATE`, `DELETE` dan `TRUNCATE`.
- Satu-satunya pintu: fungsi `audit_prune(batch)`, dipanggil job harian `audit-retention`
  (kunci advisory `0x706d_0017`). Ia menyalakan setelan `audit.retention` hanya di transaksinya,
  dan trigger tetap menolak baris yang umurnya kurang dari 12 bulan.
- Tidak ada foreign key dari `audit_events`: menghapus user atau proyek tidak menyentuh log.
- Rollback ke image lama aman: migrasi 0036 hanya menambah tabel, fungsi dan satu indeks
  (`activities_created_idx`); image lama tidak membaca atau menulisnya. Migrasi turun (down)
  membuang semuanya.
- Setelah `admin after-restore` pada dump yang lebih tua dari 0036, tabel belum ada: perintah tetap jalan
  tanpa mencatat. Log yang dipulihkan berhenti pada waktu backup.

## Email keluar

`email_outbox` menyimpan tautan hidup (token undangan, atur ulang, pemohon) di badan email. Itu sudah
dibersihkan: badan diganti teks tetap saat email terkirim (`MarkEmailSent`), dan untuk email gagal 30 hari
setelah dibuat (`RedactFailed`). Mulai migrasi ini baris terkirim **dan gagal** disimpan 12 bulan
(`jobs.SentEmailRetention`; sebelumnya terkirim 30 hari dan gagal tanpa batas) supaya daftar "Email keluar"
berguna. Yang tersisa: jenis, penerima, subjek, status, jumlah percobaan, kesalahan terakhir. Email terakhir
tiap task yang memegang pemohon tetap dipertahankan seperti sebelumnya. Penampil tidak pernah memilih kolom
`html`, `text` atau `dedupe_key`.

## Penampil

`/api/admin/audit/{events,emails,events.csv,emails.csv,groups}`: sesi admin saja (bukan di
`TokenRoutes`/`MCPRoutes`, `NoToken` + `RequireAdmin`), `Cache-Control: no-store`. Daftar memakai kursor
`(waktu, id)`, 50 baris per halaman (maksimum 100). CSV: dialirkan per 500 baris, maksimum 50.000 baris
(bila lebih, baris terakhir berisi catatan), UTF-8 dengan BOM untuk Excel, sel yang diawali `= + - @ TAB CR`
diberi apostrof di depan, jeda baris diganti spasi.
