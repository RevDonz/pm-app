# Beberapa pemohon per task (migrasi 0035)

Keputusan pemilik: satu task punya sampai 10 pemohon (nama + email, unik per email tanpa membedakan huruf besar/kecil).

## Aturan

1. **Semua harus mengonfirmasi.** Saat task masuk Menunggu Konfirmasi, tiap pemohon mendapat email `awaiting_confirmation` dengan tautan miliknya sendiri. Task menjadi Done hanya bila semua pemohon sudah mengonfirmasi. Satu penolakan mengakhiri putaran seketika dan task kembali seperti sebelumnya (In Progress bila ada penerima tugas, selain itu To Do). Lewat 7 hari tanpa penolakan, sistem menutupnya (alasan: "tidak ada yang keberatan tetapi belum semua pemohon menjawab (n dari m ...)"; untuk satu pemohon teks lama tetap). "Tutup tanpa konfirmasi" tidak berubah.
2. **Satu percakapan.** Komentar developer bertanda "kirim ke pemohon" dikirim ke semua pemohon (tautan sendiri-sendiri, lewat throttle per pengirim dan per penerima, dedupe `comment:<id>:<email>`). Halaman pemohon menampilkan seluruh utas (komentar tim yang dikirim ke pemohon dan komentar semua pemohon, diberi nama pengomentar; tim tetap "Tim developer"). Pemohon yang sudah menjawab melihat "Anda sudah mengonfirmasi. Menunggu pemohon lain."; setelah putaran selesai, tautan lain menampilkan hasil. Halaman hanya menampilkan jumlah ("2 dari 3"), tidak pernah nama atau email pemohon lain.
3. **Pembatalan** mengirim email `cancelled` ke semua pemohon (throttle per penerima; satu penerima yang kena batas dicatat sebagai `requester_email_skipped` dengan nama, yang lain tetap terkirim).
3a. **Pemohon yang ditambah di tengah putaran** menerima email `awaiting_confirmation` dengan tautan sendiri lewat throttle sendiri (`workflow/mailthrottle.go`): maksimal `MaxLateAwaitingPerRecipient = 5` email awaiting per kotak masuk (putaran normal dan tambahan digabung) dan `MaxLateAwaitingPerActor = 30` tambahan per anggota, per 24 jam. Add/remove/add dihitung karena tiap tambah membuat baris baru. Bila terkena batas, edit tetap berhasil: pemohon tetap masuk daftar dan putaran menunggunya, tidak ada tautan/email, aktivitas `requester_email_skipped` (`email_kind: awaiting_confirmation`, nama pemohon) dicatat, panel menampilkan "Belum ada tautan" dan tombol Kirim ulang, berdasarkan `needs_link` pada tiap entri `requesters` (dihitung server: putaran pending, belum konfirmasi, dan tidak ada tautan aktif yang dibuat pada/setelah putaran itu; email lama, email `cancelled`/`developer_reply`, atau tautan putaran lama tidak dihitung; web tidak menebak dari `last_email`; handler resend memakai predikat yang sama) (lewat batas yang sama; bila masih penuh, 429 `mail_limit`). Email putaran normal (semua pemohon saat task masuk Menunggu Konfirmasi) tidak pernah dilewati, tetapi ikut dihitung di angka per kotak masuk. Indeks pendukung: migrasi 0037.

## Titik desain

| Kasus | Keputusan |
|---|---|
| Tambah pemohon saat putaran berjalan | Ia mendapat email putaran itu (tautan baru) dan putaran kini membutuhkannya. Putaran, catatan, dan masa berlaku tidak berubah. |
| Hapus pemohon saat putaran berjalan | Tautannya dicabut, jawabannya di putaran itu dibuang. Bila yang tersisa semuanya sudah mengonfirmasi, putaran selesai sebagai `confirmed` dan task menjadi Done oleh "Sistem". Pemohon terakhir tidak boleh dihapus saat menunggu (`requester_required`, seperti sebelumnya). |
| Semua pemohon diganti (mis. mengganti email pemohon tunggal) | Tidak ada yang tersisa dari daftar lama: putaran dibatalkan dan putaran baru (catatan sama) dikirim ke semua, seperti perilaku lama. |
| Ganti email satu pemohon | Sama dengan hapus + tambah: tautan lama dicabut, orang baru bergabung ke putaran. |
| Pemohon yang sudah mengonfirmasi lalu menolak/mengonfirmasi lagi | Diabaikan (halaman menampilkan keadaan terkini), tidak ada transisi kedua. |
| Aktivitas | `requester_added` / `requester_removed` {name,email}; satu pemohon diganti satu pemohon, ganti nama, dan pemohon tunggal yang dikosongkan tetap `requester_changed` {from,to} (baris lama tetap terbaca); `confirmation_acknowledged` {confirmed,total}; `confirmation_sent` memuat `count`. |
| Permintaan masuk (intake) | Tetap satu pemohon (`intake_single_requester`); setelah diterima bisa lebih dari satu. |
| Webhook, token API, MCP | Tidak pernah memuat data pemohon (payload publik memakai daftar putih; `requesters` tidak ikut). Token/MCP tidak bisa mengisi `requesters`, `requester_name`, `requester_email` (403 `token_not_allowed`). |

## API

- Item: `requester` (pemohon pertama, bentuk lama) dan `requesters` (`[{name,email,confirmed,last_email}]`, tidak pernah null). `requester.confirmation` bertambah `confirmed` dan `total`.
- POST/PATCH menerima `requesters: [{name,email}]` (seluruh daftar, urutan = urutan daftar). Field lama `requester_name`/`requester_email` tetap berlaku dan bekerja pada pemohon pertama; mengirim keduanya sekaligus = 422 `requester_conflict`. Kesalahan lain: `too_many_requesters`, `duplicate_requester`, `invalid_requester_email`, `intake_single_requester`.
- Halaman pemohon (`GET /api/r/{token}`): `confirmation.confirmed|total|you_confirmed`, utas dengan `mine`.

## Data dan rollback

Migrasi 0035 hanya menambah: `item_requesters` (id, item_id, name, email citext, position; unik per `(item_id, email)`) dan `confirmation_acks` (siapa sudah mengonfirmasi di tiap putaran). Backfill dari pemohon tunggal yang ada (nama kosong -> bagian sebelum `@`; ronde yang sudah `confirmed` dijawab pemohon itu). Down menghapus kedua tabel; task, kolom pemohon, dan putaran tetap, pemohon selain yang pertama hilang.

Kolom lama `work_items.requester_name/requester_email` selalu mencerminkan pemohon PERTAMA (ditulis api pada setiap perubahan daftar), `confirmations` tetap satu baris per putaran (`pending` sampai selesai, ditolak, atau kedaluwarsa), dan `requester_links` tetap satu baris per orang. Image api sebelumnya karena itu membaca task yang masuk akal.

Image lama di tengah putaran: tautan pemohon pertama masih berlaku dan, di image lama, SATU konfirmasi darinya langsung menyelesaikan task (tidak tahu jawaban pemohon lain); tautan pemohon lain menjadi "Tautan tidak berlaku"; email baru dikirim hanya ke pemohon pertama. Saat image baru naik lagi, `items.ReconcileRequesters` (dijalankan setiap start api) menyamakan daftar dengan kolom lama: task buatan image lama diberi daftar, pemohon pertama yang diubah/dikosongkan oleh image lama menggantikan/menghapus entri pertama (tautannya dicabut).
