# Desain: Aplikasi Project Management Tim Developer (nama sementara "pm-app")

Tanggal: 2026-12-10 · Status: draf untuk disetujui

## 1. Tujuan dan alasan

Tim developer di kantor butuh tempat untuk mengelola **task dan bug proyek-proyek aplikasi**.

Alternatif yang ada tidak cocok:
- **Jira dan ClickUp** berbayar.
- **Trello** hanya kanban.
- **Plane** (self-hosted) sudah dicoba, tetapi **tidak terasa realtime**: perubahan orang lain baru terlihat setelah refresh.

Karena itu tim memutuskan membangun aplikasi sendiri yang dipasang di server kantor. Ada dua alasan utamanya:

1. **Realtime sungguhan.** Semua perubahan langsung terlihat oleh semua orang tanpa refresh.
2. **Alur pemohon.** Orang kantor di luar tim developer yang meminta fitur atau melaporkan bug akan diberi email saat pekerjaannya selesai. Pemohon bisa mengonfirmasi "sudah sesuai" atau berkomentar, tanpa perlu akun. Fitur ini tidak ada di Plane maupun Jira versi gratis.

Tampilannya harus **profesional tetapi playful, dan mudah dipakai**.

## 2. Pengguna

- **Pengguna aplikasi:** hanya tim developer internal. Diasumsikan paling banyak sekitar 50 orang dan satu organisasi. Jumlah pastinya belum disebut user (lihat §12).
- **Pemohon:** siapa saja di kantor, misalnya CS, finance, atau manajemen. Pemohon **tidak punya akun**. Mereka melapor ke developer lewat chat atau lisan, lalu **developer yang mencatat** task beserta nama dan email pemohon. Pemohon hanya berinteraksi lewat email dan halaman konfirmasi.

## 3. Sasaran, bukan sasaran, dan anti-sasaran

**Sasaran**
- Semua fitur inti Plane Community Edition tersedia, dikerjakan bertahap (§9).
- Realtime di seluruh aplikasi: papan, list, detail task, komentar, notifikasi, dan tanda siapa yang sedang online.
- Alur konfirmasi pemohon lewat email.
- Mencatat task atau bug harus **sangat cepat** (ketik judul lalu Enter). Developer yang mencatat semuanya, jadi form yang ribet akan membuat aplikasi ditinggalkan.
- Bisa dipasang sendiri di VPS kantor dengan Docker.

**Bukan sasaran (ditunda atau tidak dikerjakan)**
- Fitur yang di Plane berbayar: epics, workflow/approval, task berulang, template proyek, time tracking, dashboard lanjutan, integrasi GitHub/GitLab/Slack, SSO, dan audit log. Semuanya ditunda ke setelah fase 3.
- Multi-organisasi, langganan, atau penjualan ke pihak luar.
- Aplikasi mobile native. Web harus tetap nyaman dipakai di layar HP, tetapi prioritasnya desktop.
- Akun atau portal untuk pemohon.

**Anti-sasaran (gagal walaupun secara teknis berjalan)**
- Terasa lambat atau tidak sinkron. Kalau dua orang melihat isi papan yang berbeda, alasan utama aplikasi ini dibuat hilang.
- Mencatat bug lebih repot daripada menulisnya di chat.
- Tampilan kaku dan "korporat", atau sebaliknya terlalu ramai sampai melelahkan dipakai seharian.
- Pemohon bisa melihat task lain atau data internal tim lewat tautan konfirmasinya.

## 4. Batasan

- **Stack (keputusan user):** frontend **Next.js**, backend **Go**.
- **Deploy (keputusan user):** di **VPS kantor dengan Docker** (docker compose).
- **Email:** lewat SMTP yang bisa dikonfigurasi (host, port, user, password, alamat pengirim) memakai environment variable. Server email yang akan dipakai belum ditentukan.
- **Zona waktu:** tampilan memakai WIB (Asia/Jakarta). Data disimpan dalam UTC.
- **Bahasa antarmuka:** Indonesia. Nama status tetap memakai istilah yang disepakati (To Do, In Progress, dan seterusnya).

## 5. Pendekatan yang dipertimbangkan

| # | Pendekatan | Kelebihan | Kekurangan |
|---|---|---|---|
| **1 (dipilih)** | **Go API + WebSocket hub + PostgreSQL.** Go menyiarkan setiap perubahan ke klien yang terhubung. Next.js menjadi tampilannya. Pages yang bisa diedit bersama memakai container Hocuspocus/Yjs tersendiri. | Kendali penuh, struktur standar yang mudah dirawat, PostgreSQL kuat untuk filter, analytics, dan Gantt | Paling banyak yang ditulis sendiri (auth, upload, penyiaran realtime) |
| 2 | **PocketBase** sebagai framework Go. Realtime, auth, file, dan admin sudah bawaan. | Paling cepat jadi, cukup satu program | Memakai SQLite, terikat pada PocketBase yang masih versi 0.x, struktur kurang bebas |
| 3 | **Local-first sync engine** seperti Linear | Terasa paling instan, bisa dipakai sebentar saat offline | Mesin sinkronisasi harus dibuat sendiri di Go, terlalu rumit untuk versi pertama |

**Alasan memilih #1 (dipilih user):** realtime adalah alasan utama meninggalkan Plane, dan fitur intinya banyak (Gantt, analytics, filter). Tim perlu fondasi yang dikuasai penuh, bukan yang bergantung pada framework pihak lain.

## 6. Keputusan produk (dari user)

### 6.1 Cakupan fitur
**Semua fitur inti Plane wajib ada.** Fitur berbayar Plane ditunda.

Fitur inti:
- **Work items** (task, bug, fitur) dengan isian: status, prioritas, assignee (bisa lebih dari satu), label, tanggal mulai dan tenggat, estimasi poin, sub-task, relasi (memblokir, diblokir oleh, duplikat, terkait), dan lampiran.
- **Tampilan:** List, Kanban, Spreadsheet, Kalender, Gantt.
- **Cycles:** sprint dengan grafik burndown.
- **Modules:** kelompok task per fitur atau bagian aplikasi.
- **Views:** filter yang disimpan.
- **Pages:** dokumen atau wiki per proyek yang bisa diedit bersama.
- **Intake:** kotak masuk yang disaring sebelum menjadi task.
- **Kolaborasi:** komentar, mention @nama, riwayat aktivitas, dan notifikasi.
- **Analytics.**
- **Command palette (Ctrl+K)** dan shortcut keyboard.
- **Lain-lain:** beberapa proyek, arsip, impor dari Jira/Linear, API, dan webhook.

### 6.2 Alur status (disepakati)

```
Backlog → To Do → In Progress → In Review → Menunggu Konfirmasi → Done
                       ↑                            │
                       └──── pemohon: "belum sesuai" ┘
              (tidak ada respons 7 hari → otomatis Done)
```

- Ditambah status **Dibatalkan** sebagai status akhir alternatif *(keputusan Claude: Plane juga punya status ini, dan tim tetap butuh cara menutup task yang tidak jadi dikerjakan)*.
- Task **tanpa email pemohon** melewati "Menunggu Konfirmasi". Kalau seseorang memindahkannya ke Done, statusnya langsung Done.
- **Penyimpanan status** *(keputusan Claude)*: status disimpan sebagai tabel per proyek. Setiap status punya **kategori sistem** yang tetap: `backlog`, `unstarted`, `started`, `review`, `awaiting_confirmation`, `done`, `cancelled`.
  - Logika alur pemohon, kolom kanban, burndown, dan analytics membaca **kategori**, bukan nama status.
  - Fase 1 memakai set bawaan di atas, tanpa fitur ubah status.
  - Mulai fase 2, nama dan urutan status bisa diubah, dan status baru bisa ditambah per proyek (seperti di Plane), selama kategori `awaiting_confirmation` dan `done` tetap ada.

### 6.3 Fitur pemohon (requester), yang membedakan aplikasi ini
- Setiap work item boleh punya **nama pemohon** dan **email pemohon** (opsional).
- Saat task masuk ke **Menunggu Konfirmasi**, sistem mengirim email ke pemohon. Isinya judul, ringkasan, catatan penyelesaian dari developer (opsional, diisi saat memindahkan status), dan **tautan unik**.
- Tautan itu membuka **halaman konfirmasi publik tanpa login** yang hanya menampilkan task tersebut. Pemohon bisa:
  - klik **"Sudah sesuai"**, lalu task otomatis pindah ke **Done**; atau
  - klik **"Belum sesuai"** dan menulis komentar, lalu task kembali ke **In Progress** *(keputusan Claude: In Progress kalau task punya assignee, To Do kalau tidak)*.
- Komentar pemohon masuk ke **thread komentar task yang sama**, ditandai sebagai "Pemohon", dan langsung memicu notifikasi realtime ke assignee.
- **Tidak ada respons dalam 7 hari:** task otomatis pindah ke Done, dengan catatan aktivitas "ditutup otomatis, tidak ada respons pemohon".
- **Yang dilihat pemohon** *(keputusan Claude, demi keamanan)*: hanya **judul** dan **catatan untuk pemohon**, yaitu catatan penyelesaian yang diisi lewat dialog kecil saat task dipindah ke Menunggu Konfirmasi. **Deskripsi task tidak pernah ditampilkan**, karena bisa berisi stack trace, tautan internal, atau kredensial staging.
- **Intake** hanya diisi oleh anggota tim, sebagai antrean saring internal. Tidak ada formulir publik *(keputusan Claude, sesuai §2)*.
- **Pemohon diganti:** kalau email pemohon diubah, token lama dimatikan. Kalau task sedang Menunggu Konfirmasi, email dikirim ke alamat yang baru.
- **Task ditarik keluar dari Menunggu Konfirmasi secara manual** oleh developer: tombol konfirmasi di halaman pemohon nonaktif, tanpa email ke pemohon.
- **Percakapan dua arah (keputusan user).** Saat menulis komentar, developer bisa mencentang **"kirim ke pemohon"**. Komentar yang dicentang dikirim lewat email ke pemohon dan tampil di halaman pemohon. Komentar tanpa centang tetap internal dan tidak pernah terlihat oleh pemohon. Pemohon bisa membalas dari halaman yang sama **selama task belum Done atau Dibatalkan**, dan balasannya masuk ke thread task.
- **Task yang punya pemohon dipindah langsung ke Done (keputusan user).** Task otomatis dialihkan ke **Menunggu Konfirmasi** dan pemohon diberi email. Tersedia aksi **"Tutup tanpa konfirmasi"** yang wajib diisi alasan dan tercatat di riwayat.
- **Task yang punya pemohon dibatalkan (keputusan user).** Pemohon diberi email pemberitahuan. Centang ini aktif secara bawaan dan bisa dimatikan saat membatalkan.

### 6.4 Tampilan: gaya A "Ramah & Bersih" (dipilih user dari mockup)
- Latar terang dan lembut (#f7f7fb), kartu putih dengan sudut membulat sekitar 12px dan bayangan halus.
- Aksen ungu-indigo (#6d5efc, gradasi ke #a78bfa).
- Chip label pastel: bug pink-merah, fitur biru, prioritas tinggi oranye.
- Emoji sebagai penanda kolom dan tipe (🐞 Bug, ✨ Fitur, 📋 To Do, 🚀 In Progress, ⏳ Menunggu Konfirmasi).
- Indikator online berupa titik hijau dan tumpukan avatar. Notifikasi perubahan realtime muncul sebagai toast gelap di kanan bawah.
- Mockup acuan: `.superpowers/brainstorm/*/content/visual-style.html` (opsi A).

### 6.5 Detail UX dan design token (dari review UI Designer; keputusan Claude)

**Token mode terang.** Semua kombinasi warna ini sudah dicek lulus WCAG AA.
- Latar `#f7f7fb`, permukaan `#fff`, border kartu `#e6e6f0` (supaya kartu tetap terlihat terpisah di monitor kantor yang murah).
- Teks `#1f2140`, teks redup `#6b6e8a`.
- Aksen `#6d5efc` untuk isian dan focus ring. Teks aksen dan tombol bertulisan putih memakai `#5b4cf0`. Gradasi hanya untuk logo dan dekorasi, tidak pernah di belakang teks.

**Chip.** Latar pastel tetap, warna teksnya digelapkan: bug `#c0284f`, fitur `#1760b8`, prioritas tinggi `#9a5506`. Setiap chip punya emoji atau label teks, jadi maknanya tidak hanya bergantung pada warna.

**Mode gelap gaya A.**
- Latar `#15161f`, permukaan `#1c1d2a`, border `#2a2c3d`.
- Teks `#e7e8f3`, teks redup `#9a9cb5`, aksen `#a99bff`.
- Chip: bug `#ff8fa6` di atas `#3a1d27`, fitur `#8cc4ff` di atas `#16273d`, tinggi `#f7bd5a` di atas `#35280f`.
- Toast memakai permukaan `#2a2c3d` dengan border.

**Avatar.** Memakai palet tetap yang lolos kontras 4.5:1 dengan teks putih. Titik online diberi cincin putih 2px dan tooltip.

**Skala visual.**
- Ukuran teks 12/13/14/16/20/24px. Body 14px, chip minimal 11px tebal 600.
- Radius: kartu 12px, kontrol 8px, chip bulat penuh.
- Spasi kelipatan 4px.
- Gerak 150–200ms ease-out, dan dimatikan untuk `prefers-reduced-motion`.

**Emoji.** Hanya dipakai untuk tipe dan kolom. Navigasi memakai ikon monokrom, supaya tidak ramai dipakai seharian.

**Konfeti.** Hanya muncul untuk task yang Anda selesaikan sendiri, berukuran kecil, paling banyak sekali per menit.

**Umpan balik realtime.**
- Toast tampil 4 detik, maksimal 3 sekaligus. Event dalam rentang 2 detik digabung. Toast berhenti saat disorot kursor, dan **tidak pernah muncul untuk aksi sendiri**. Ditandai `aria-live="polite"`.
- Kartu yang diubah orang lain diberi garis tepi aksen selama 1.5 detik, tanpa toast tambahan.
- Saat koneksi putus, banner atas menampilkan "Menyambung ulang…" dan titik online berubah abu-abu.

**Input cepat (fase 1).**
- Kolom input ada di atas setiap kolom kanban dan di atas List. Tombol `N` membuka input cepat dari mana saja.
- Token di dalam teks: `!bug` / `!fitur`, `@nama`, `#tinggi`, dan `req:email` untuk pemohon. Detail lain bisa dibuka lewat baris yang dapat diperluas.
- Nilai bawaan: tipe Task, status sesuai kolom, tanpa assignee.

**Dialog "Menunggu Konfirmasi".** Saat task dipindah ke status ini, muncul dialog kecil berisi catatan untuk pemohon (opsional) dan pratinjau email. Kartu lalu menampilkan hitung mundur 7 hari dan status email (terkirim, gagal, mencoba ulang).

**Halaman pemohon.**
- Tata letak minimal: satu kolom 560px, mobile-first. Hanya ada nama aplikasi dan tim, tanpa sidebar internal.
- "Sudah sesuai" adalah tombol utama dengan langkah konfirmasi. "Belum sesuai" wajib diisi komentar.
- Ada empat keadaan akhir: terima kasih, sudah dijawab, tautan tidak berlaku, dan read-only untuk task Done atau Dibatalkan.

**Inbox notifikasi.** Notifikasi dikelompokkan per task dan dibedakan antara sudah dan belum dibaca. Ada tombol "tandai semua dibaca". Balasan pemohon ditandai dengan tampilan khusus.

**Mobile (layar di bawah 768px).**
- Tampilan bawaan List. Kanban menampilkan satu kolom per layar, dengan tab dan geser.
- Drag di layar sentuh dimulai dengan tekan lama 250ms.
- Target sentuh minimal 44px. Sidebar menjadi drawer.

**State kosong, memuat, dan error** didesain untuk papan, kolom, inbox, dan proyek baru.

## 7. Keputusan teknis dan produk yang diambil Claude (disetujui user dalam ringkasan)

- **Font:** Plus Jakarta Sans.
- **Mode tampilan:** mode terang sebagai bawaan, mode gelap tersedia.
- **Animasi:** mikro-animasi yang menyenangkan, misalnya konfeti kecil saat task pindah ke Done. Harus menghormati `prefers-reduced-motion`.
- **Login:** email dan password, tanpa pendaftaran bebas. **Admin mengundang** anggota lewat email (tautan undangan berlaku 7 hari). Tersedia reset password lewat email.
- **Peran:** **admin** (kelola anggota, proyek, dan pengaturan) dan **member** (semua pekerjaan task). Siapa pun boleh membuat dan meng-assign task, termasuk mengambil task sendiri.
- **Visibilitas proyek (keputusan user):** semua anggota bisa melihat semua proyek secara bawaan. Proyek bisa dijadikan **privat**, dan proyek privat hanya terlihat oleh anggotanya, termasuk admin yang sudah ditambahkan sebagai anggota proyek itu. Aturan ini berlaku di semua endpoint, channel WebSocket, pencarian, presence, notifikasi, dan token API.
- **Notifikasi:**
  - Di dalam aplikasi secara realtime, untuk: di-assign, di-mention, komentar di task yang diikuti, balasan pemohon, dan perubahan status task yang diikuti.
  - Email ke anggota tim opsional dan bisa dimatikan per orang.
  - Email ke pemohon selalu dikirim.
- **Tipe work item:** Task, Bug, dan Fitur. Bug punya isian tambahan: langkah reproduksi, tingkat keparahan, versi aplikasi, dan lingkungan (production/staging).
- **Penomoran:** kode proyek ditambah nomor urut, misalnya `BIL-142`.

## 8. Arsitektur

### 8.1 Komponen (docker compose)

| Service | Isi |
|---|---|
| `web` | Next.js (App Router). Halaman aplikasi sebagian besar client components. Juga menyajikan halaman konfirmasi pemohon. |
| `api` | Satu binary Go: REST API, WebSocket hub, dan background worker (antrean email, tutup otomatis 7 hari, kedaluwarsa undangan). |
| `db` | PostgreSQL. |
| `collab` | Hocuspocus (Node) untuk edit bersama di Pages. **Baru ditambahkan di fase 3.** |
| Reverse proxy | Caddy dengan HTTPS otomatis di **domain publik** (keputusan user). Domainnya diatur lewat environment variable. Rute: `/` ke web, `/api` dan `/ws` ke api, jadi cookie sesi berada di origin yang sama dan tidak perlu CORS. **Hanya halaman pemohon (`/r/...`) dan endpoint-nya yang bisa diakses tanpa login.** Semua bagian lain wajib login. |

Lampiran disimpan di **volume disk** milik `api`, di belakang antarmuka penyimpanan supaya nanti bisa dipindah ke penyimpanan yang kompatibel dengan S3.

### 8.2 Realtime (disempurnakan dari review Backend Architect)

**Event ditulis di dalam transaksi yang sama dengan perubahan data.** Setiap perubahan lewat API Go menjalankan langkah berikut dalam satu transaksi:
1. `UPDATE projects SET event_seq = event_seq + 1 RETURNING event_seq`. Kunci baris ini memaksa event satu proyek ter-commit berurutan, jadi nomor urut tidak pernah melompat atau tertukar.
2. `INSERT` ke tabel **`project_events`**. Event membawa entitas lengkap beserta `version`, `client_mutation_id`, dan tombstone untuk penghapusan.

Tabel `project_events` sekaligus berfungsi sebagai outbox, sumber resync, dan sumber webhook di fase 3.

**Penyiaran.** Setelah commit, satu goroutine dispatcher membaca event yang lebih baru dari event terakhir yang sudah dikirim, lalu menyiarkannya lewat WebSocket hub. Dispatcher dibangunkan oleh sinyal di dalam proses. Pub/sub ada di belakang interface, supaya nanti bisa diganti LISTEN/NOTIFY kalau API dijalankan lebih dari satu instance.

**Log aktivitas terpisah dari event sinkronisasi.** Log aktivitas, yang ditampilkan ke pengguna, diturunkan dari event, bukan sebaliknya.

**Muat awal tanpa celah.**
- Klien berlangganan WebSocket dulu dan menampung event yang datang.
- Klien lalu memuat data. Data dan `event_seq` saat itu diambil dalam satu transaksi REPEATABLE READ.
- Klien menerapkan event yang tertampung yang nomornya lebih besar dari `event_seq` tersebut.
- Event yang `version`-nya tidak lebih baru dari data lokal diabaikan.
- Klien mengenali gema aksinya sendiri lewat `client_mutation_id`.

**Tersambung ulang.** Klien meminta event sejak nomor terakhir yang diketahuinya. Event disimpan sekitar 30 hari. Kalau celahnya lebih jauh dari itu, server membalas `resync_required` dan klien memuat ulang data penuh.

**Klien.** Cache data (misalnya TanStack Query) diperbarui dari event. Aksi pengguna memakai optimistic update dan dibatalkan kalau server menolak.

**Presence.** Menampilkan siapa yang online di proyek dan siapa yang sedang membuka task yang sama.

**Edit bersamaan.** Setiap isian diperbarui sendiri-sendiri, dan perubahan terakhir yang menang. Khusus untuk deskripsi ada pengecekan `version`: kalau ada konflik, pengguna diberi pilihan untuk menimpa atau memuat versi terbaru.

**Urutan kartu.** Memakai fractional indexing dengan kolom `COLLATE "C"`, dan nilai yang sama dipisahkan berdasarkan id. Urutannya berlaku per proyek, jadi kartu tetap di posisi relatifnya saat berpindah kolom.

**Nomor task** seperti `BIL-142` diambil dari baris penghitung per proyek di dalam transaksi, dengan cara yang sama seperti `event_seq`.

### 8.3 Keamanan tautan pemohon
- Token acak minimal 32 byte. **Yang disimpan di database hanya hash-nya.** Token terikat ke satu work item dan satu email pemohon. Token tetap berlaku selama email pemohon tidak berubah, supaya percakapan dua arah bisa jalan memakai satu tautan.
- Aksi "Sudah sesuai" dan "Belum sesuai" hanya aktif saat task berada di kategori `awaiting_confirmation`, dan terikat ke **id konfirmasi** yang sedang berjalan. Setiap kali task masuk lagi ke Menunggu Konfirmasi, id konfirmasi baru dibuat, dan tombol dari masa konfirmasi sebelumnya tidak berlaku.
- Balasan biasa dari pemohon bisa dikirim selama task belum Done atau Dibatalkan.
- Setelah task Done atau Dibatalkan, tautan hanya menampilkan status (read-only) *(keputusan Claude)*.
- Halaman pemohon hanya menampilkan judul, catatan untuk pemohon, status, dan komentar yang ditandai "kirim ke pemohon". Komentar internal tim, deskripsi task, assignee, dan data proyek lain tidak ditampilkan.
- Endpoint publik diberi rate limit.
- **Tahan terhadap pemindai tautan email**, seperti Microsoft Safe Links yang otomatis membuka setiap tautan. Membuka tautan (GET) **hanya menampilkan halaman**. Konfirmasi dan penolakan dikirim lewat **POST dari tombol**, dan aman diulang: klik kedua hanya menampilkan keadaan saat itu. Halaman memakai `Referrer-Policy: no-referrer`.
- **Satu pintu untuk perubahan status.** Balasan pemohon, tutup otomatis 7 hari, dan perpindahan manual oleh developer semuanya lewat **satu fungsi Go**, dengan `UPDATE … WHERE` bersyarat pada kategori status dan id konfirmasi. Event, aktivitas, dan email ditulis di transaksi yang sama.
- **Tutup otomatis.** Tabel konfirmasi punya `expires_at` yang diberi indeks. Sebuah ticker mengambil baris yang sudah kedaluwarsa dengan `FOR UPDATE SKIP LOCKED`, dan ikut memproses yang kedaluwarsa saat server mati.
- **Komentar pemohon** disimpan dengan `user_id` kosong, ditambah salinan nama dan email pemohon.

### 8.4 Email
- **Antrean di database.** Email dimasukkan ke antrean di **transaksi yang sama** dengan perubahan statusnya.
- Setiap email punya kunci dedupe, misalnya `(confirmation_id, kind)`, supaya tidak terkirim dua kali.
- Worker memakai `SKIP LOCKED`, `next_attempt_at`, dan batas jumlah percobaan. Setelah batas itu email ditandai **gagal**, terlihat di riwayat task, dan ada **tombol kirim ulang**.
- Template HTML sederhana bergaya A, dalam Bahasa Indonesia.

### 8.5 Auth, file, job, dan format teks (dari review Backend Architect; keputusan Claude)
- **Sesi disimpan di database** sebagai token acak yang hanya disimpan hash-nya, dikirim lewat cookie httpOnly. Tidak memakai JWT. Dengan begitu, menghapus anggota langsung berlaku dan juga memutus WebSocket-nya.
- Header `Origin` dicek saat WebSocket dibuka (mencegah pembajakan WebSocket dari situs lain) dan pada setiap REST yang mengubah data (perlindungan CSRF). Password disimpan dengan hash argon2id.
- **Lampiran** disajikan lewat API dengan pengecekan izin, ditambah `Content-Disposition: attachment` dan `X-Content-Type-Options: nosniff`, supaya file SVG atau HTML yang diunggah tidak bisa menjalankan skrip.
- **Backup** mencakup **`pg_dump` dan volume lampiran**.
- **Background job** memakai advisory lock Postgres atau `SKIP LOCKED`, supaya tidak berjalan ganda saat container lama dan baru tumpang tindih ketika deploy.
- **Format teks kaya** untuk deskripsi dan komentar memakai **JSON TipTap/ProseMirror** sejak fase 1. Format ini cocok dengan Pages berbasis Yjs di fase 3 dan memudahkan membaca @mention. Kalau mulai dengan Markdown, nanti perlu migrasi.
- **Persiapan fase 3 (Pages):** Go menerbitkan token berumur pendek untuk Hocuspocus, dan isi Pages disimpan juga di Postgres supaya bisa dicari.

## 9. Tahapan

**Fase 1: bisa menggantikan Trello**
- Login, undangan anggota, peran admin dan member.
- Proyek, work item (Task, Bug, Fitur) dengan isian inti (status, prioritas, assignee, label, tenggat), dan input cepat.
- Tampilan Kanban dan List, dengan drag and drop.
- Komentar, mention, riwayat aktivitas, dan notifikasi di aplikasi.
- Realtime penuh dan presence.
- Alur pemohon lengkap: email, halaman konfirmasi, kembali ke In Progress, tutup otomatis 7 hari.
- Mode terang dan gelap, pengaturan SMTP, docker compose siap pasang.
- **Impor dari Trello** lewat file export JSON per board (keputusan user). Kartu menjadi work item, list menjadi status yang dipetakan ke kategori, dan label serta komentar ikut dipindahkan. Anggota Trello dipetakan ke anggota aplikasi secara manual saat impor.
- Proyek privat (§7).

**Fase 2: fitur kerja tim**
- Cycles (sprint dan burndown), Modules, Views (filter tersimpan), Intake.
- Sub-task, relasi antar-task, estimasi poin, tanggal mulai, lampiran.
- Command palette (Ctrl+K), pencarian (full-text Postgres), shortcut keyboard, arsip.

**Fase 3: perencanaan dan dokumentasi**
- Tampilan Spreadsheet, Kalender, dan Gantt.
- Analytics.
- Pages dengan edit bersama (container `collab`).
- Impor dari Jira dan Linear, API publik (token pribadi), dan webhook.

## 10. Diserahkan ke builder
- Pustaka spesifik: router HTTP Go, alat migrasi dan query (disarankan sqlc dan goose/golang-migrate), pustaka WebSocket, komponen UI (disarankan Tailwind + Radix/shadcn yang disesuaikan ke gaya A), drag and drop (disarankan dnd-kit), dan pustaka Gantt atau kalender.
- Skema database rinci, selama mendukung semua yang ada di §6 dan §8.
- Struktur folder repo (monorepo `web/` + `api/` disarankan).
- Strategi test. Minimal: test logika alur status dan pemohon di Go, dan test E2E untuk realtime antar dua browser serta alur pemohon.
- Backup: skrip harian `pg_dump` dan salinan volume lampiran, ditambah dokumentasi restore.

## 11. Kriteria berhasil
- Dua orang membuka papan yang sama. Kartu yang dipindah salah satunya muncul di layar yang lain dalam waktu kurang dari 1 detik, tanpa refresh.
- Mencatat bug dari chat cukup dengan judul dan Enter, dalam waktu di bawah 10 detik.
- Pemohon menerima email, membuka tautan tanpa login, dan tanggapannya langsung terlihat oleh developer.
- Tim berhenti memakai Trello setelah fase 1.

## 12. Cara pengerjaan
- Dibangun oleh user bersama Claude Code, di repo `~/Projects/pm-app`. Tidak ada tenggat tetap. Fase dikerjakan berurutan, dan setiap fase harus bisa dipakai tim sebelum fase berikutnya dimulai.

## 13. Pertanyaan terbuka (tidak menghalangi perencanaan)
- Jumlah anggota tim (asumsi sementara 50 orang atau kurang).
- Server SMTP yang dipakai, cukup diisi lewat environment variable.
- Nama domain publik dan nama aplikasi.
