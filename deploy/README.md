# Deploy produksi pm-app (VPS kantor, Docker Compose + Caddy)

Stack: **Caddy** (TLS otomatis) -> **web** (Next.js), **api** (Go), dan **collab** (edit bersama Halaman) -> **db** (PostgreSQL 17). collab tidak menyentuh database; ia memuat dan menyimpan halaman lewat api.
Hanya halaman pemohon `/r/*` yang dibuka untuk orang di luar tim; sisanya butuh login.

## Prasyarat

- **Docker Engine 28.0 atau lebih baru** (`docker version --format '{{.Server.Version}}'`): jaringan internal memakai `gateway_mode_ipv4: isolated`, yang tidak ada di versi sebelumnya.
- Plugin Compose **v2.24.4 atau lebih baru** (`docker compose version`; varian di belakang reverse proxy memakai tag `!override` yang baru ada sejak versi itu).
- Domain publik dengan **A record** yang mengarah ke IP VPS (mis. `pm.example.co.id`). DNS harus sudah menyebar sebelum start, kalau tidak Let's Encrypt gagal menerbitkan sertifikat.
- Port **80 dan 443** (TCP; 443/UDP untuk HTTP/3) terbuka di firewall VPS dan tidak dipakai layanan lain. Port 80 dipakai Caddy untuk validasi sertifikat dan redirect ke https.

## Perintah compose (`$DC`)

Semua perintah di dokumen ini memakai variabel `$DC`. Set **sekali** per sesi shell, di folder repo, sesuai varian server:

```bash
# Standar: Caddy memegang port 80/443 dan mengurus TLS sendiri
DC="docker compose -f compose.prod.yml --env-file .env"
# Di belakang reverse proxy (nginx host), lihat bagian "Di belakang reverse proxy"
DC="docker compose -f compose.prod.yml -f compose.behind-proxy.yml --env-file .env"
```

> **Peringatan (varian reverse proxy):** jangan pernah menjalankan `up`/`run` dengan `-f compose.prod.yml` saja. Compose akan membuat ulang container sesuai file dasar: **api** kehilangan gateway di `TRUSTED_PROXIES`, sehingga semua pengunjung terbaca sebagai `172.30.80.1` dan berbagi satu kuota rate limit (login bisa terkunci untuk semua orang, tanpa pesan error), dan **caddy** mencoba membuka port 80/443 lalu bentrok dengan nginx. Menaruh `COMPOSE_FILE` di `.env` tidak menolong karena variabel itu diabaikan begitu `-f` dipakai.

## Deploy pertama

```bash
git clone <url-repo> pm-app && cd pm-app
cp .env.example .env
nano .env          # isi DOMAIN, BASE_URL, POSTGRES_PASSWORD, SMTP_*
# lalu isi tiga rahasia collab, lihat "Rahasia collab" di bawah
$DC up -d --build   # $DC: lihat bagian sebelumnya
deploy/smoke.sh https://pm.example.co.id
```

Isi `.env` yang penting:

- `DOMAIN` dan `BASE_URL` harus cocok: `BASE_URL` adalah origin publik **persis** (`https://` + domain, plus `:port` bila bukan 443). API menolak (403 `bad_origin`) semua request non-GET dan sambungan `/ws` yang `Origin`-nya berbeda, jadi salah isi berarti login dan semua aksi gagal. API menormalkan nilainya (huruf kecil, port bawaan `:443`/`:80` dan `/` di akhir dibuang) dan menolak start bila `BASE_URL` berisi path, query, atau fragment (mis. `https://pm.example.co.id/app`).
- `POSTGRES_PASSWORD`: buat dengan `openssl rand -hex 24` (hex supaya aman di URL koneksi). Jangan diganti setelah database terbentuk tanpa ikut mengganti password di dalam Postgres; caranya di [Bila .env atau dump bocor](#bila-env-atau-dump-bocor).
- Nilai placeholder `ganti-...` dari `.env.example` **ditolak**: api menolak start (lihat `logs api`) dan `smoke.sh` gagal. Ganti `POSTGRES_PASSWORD`, dan `SMTP_PASSWORD` bila `SMTP_USERNAME` diisi.
- `.env` berisi rahasia dan sudah di-`.gitignore`. Jangan di-commit.

API menjalankan migrasi database otomatis setiap start.

### Rahasia collab

`COLLAB_TOKEN_SECRET`, `COLLAB_TO_API_SECRET`, dan `API_TO_COLLAB_SECRET` wajib diisi dengan **tiga nilai yang berbeda**, masing-masing minimal 32 karakter. Perintah ini membuat (atau mengganti) ketiganya di `.env` tanpa menampilkannya:

```bash
chmod 600 .env
[ -z "$(tail -c1 .env)" ] || echo >> .env      # pastikan baris terakhir diakhiri baris baru
for n in COLLAB_TOKEN_SECRET COLLAB_TO_API_SECRET API_TO_COLLAB_SECRET; do
  sed -i "/^$n=/d" .env; echo "$n=$(openssl rand -hex 32)" >> .env
done
grep -E '^(COLLAB_TOKEN_SECRET|COLLAB_TO_API_SECRET|API_TO_COLLAB_SECRET)=[0-9a-f]{64}$' .env | cut -d= -f2 | sort -u | wc -l   # harus 3
```

Bila salah satu kosong, **setiap** perintah `$DC` berhenti dengan pesan `isi ... di .env`, termasuk `$DC ps` dan `backup.sh`. Bila isinya masih `ganti-...`, terlalu pendek, atau ada yang sama, api dan collab menolak start (lihat `$DC logs api collab`).

## Membuat admin pertama

```bash
read -rs -p 'Password baru (min. 8 karakter): ' P; echo      # tidak tampil di layar
printf '%s' "$P" | $DC exec -T api /api admin create --email kamu@perusahaan.co.id --name "Nama Kamu" --password-stdin; unset P
```

Setelah itu login di `BASE_URL`, lalu undang anggota tim dari aplikasi.
Dengan `--password-stdin` password tidak masuk riwayat shell dan tidak terlihat di `ps`; jangan memakai `--password '...'` di server yang akunnya dipakai bersama. (`read -p` butuh bash.) Aplikasi belum punya menu ganti password: untuk menggantinya pakai **Lupa password** di halaman login (butuh SMTP yang berfungsi) atau perintah `admin reset-password` (lihat [Operator](#operator)). Buat **minimal dua admin** supaya satu akun yang terkunci tidak mengunci semua orang.

## Konfigurasi SMTP

Email (undangan, reset password, notifikasi, konfirmasi pemohon) dikirim lewat SMTP. Contoh untuk penyedia dengan port 587 + STARTTLS:

```
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USERNAME=pm-app@example.co.id
SMTP_PASSWORD=...
SMTP_FROM=pm-app@example.co.id
```

- `SMTP_HOST` kosong = pengiriman email **dimatikan**; email menumpuk di antrean (outbox) dan terkirim nanti setelah SMTP diisi.
- Bila `SMTP_HOST` diisi, `SMTP_FROM` **wajib** berupa alamat email yang valid (`pm-app@example.co.id` atau `Flow <pm-app@example.co.id>`); kalau tidak, api menolak start.
- **`SMTP_USERNAME` kosong berarti email dikirim tanpa login**, untuk relay yang mengenali server ini dari alamat IP-nya (mis. relay Google Workspace: `SMTP_HOST=smtp-relay.gmail.com`, `SMTP_PORT=587`, `SMTP_FROM` beralamat di domain kantor). TLS tetap wajib: bila server tidak menawarkan STARTTLS, email tidak dikirim. Pengecualian hanya `localhost`/`127.0.0.1` (Mailpit), yang memakai SMTP biasa.
- Setelah mengubah `.env`: `$DC up -d api`.
- **Lupa password** mengirim paling banyak 3 email per alamat per jam, diam-diam (jawaban ke peminta selalu sama). Orang lain yang tahu alamat seseorang bisa menghabiskan kuota itu, sehingga permintaan pemiliknya sendiri dalam jam yang sama tidak menghasilkan email baru (tautan di email terakhir yang sudah masuk tetap berlaku). Ini disengaja untuk mencegah banjir email. Bila ada yang terkunci karena ini, tunggu satu jam atau pakai `admin reset-password` (lihat [Operator](#operator)).

### Memeriksa email yang gagal terkirim

Email dikirim di latar belakang (maks. 8 percobaan dengan jeda bertambah, lalu `failed`). Aplikasi **tidak** menampilkan kegagalan email undangan atau reset password: pesan "Undangan dibuat untuk …" hanya berarti undangan tersimpan. (Email ke pemohon punya status di kartu: terkirim / gagal / mengirim….) Bila seseorang tidak menerima email, periksa:

```bash
# Log api: setiap percobaan gagal dicatat sebagai "mail: send failed" beserta errornya
$DC logs api | grep 'mail:'
# Antrean email: yang belum terkirim atau gagal
$DC exec db psql -U pm -d pm -c \
  "SELECT created_at, kind, to_email, status, attempts, last_error FROM email_outbox WHERE status <> 'sent' ORDER BY created_at DESC LIMIT 20;"
```

Isi (html/text) email yang sudah terkirim diganti penanda `(isi email dihapus setelah terkirim)` karena tautannya membawa token rahasia; baris `sent` dihapus setelah 30 hari. Baris `failed` menyimpan isinya supaya bisa dikirim ulang, tetapi hanya 30 hari: setelah itu job `prune-events` menggantinya dengan penanda yang sama (metadata dan `last_error` tetap), dan tombol kirim ulang menjawab "tidak ada email gagal". Email notifikasi yang dibatalkan saat akan dikirim (penerima nonaktif, tidak lagi bisa melihat proyek, mematikan jenis email itu, atau komentarnya sudah dihapus) ditandai `failed` dengan `last_error` berawalan `dibatalkan:`.

**Dump database yang dibuat sebelum migrasi 0006** masih memuat token mentah di isi email (undangan, reset password, tautan pemohon). Putar (rotate) token-nya atau hapus dump itu, dan jangan menyimpannya lebih lama dari perlu.

## TRUSTED_PROXIES, jaringan, dan port api

API memakai header `X-Forwarded-For` untuk rate limit per IP (login 10/menit, endpoint pemohon 30/menit, dst.), tetapi **hanya dipercaya bila koneksi langsungnya datang dari CIDR di `TRUSTED_PROXIES`**. Di `compose.prod.yml`:

- jaringan `frontend` dipatok ke subnet `172.30.80.0/24`, dan Caddy diberi alamat tetap `172.30.80.10`; `TRUSTED_PROXIES=172.30.80.10/32`, jadi hanya Caddy yang dipercaya (bukan container lain, mis. `web`);
- jaringan `backend` (internal) hanya berisi `db` dan `api`: `web`, `caddy`, dan `collab` tidak bisa menjangkau database;
- jaringan `collab_edge` (internal) hanya berisi `caddy` dan `collab`: WebSocket `/collab`. collab membaca `X-Forwarded-For` hanya dari alamat tetap Caddy di sini (`TRUSTED_PROXIES` milik service `collab`);
- jaringan `collab` (internal) hanya berisi `api` dan `collab`: panggilan internal dua arah, masing-masing dengan rahasianya sendiri. Caddy tidak ada di jaringan ini dan tidak pernah merutekan `/internal/*`.

Ketiga jaringan internal memakai mode gateway `isolated`: bridge-nya tidak punya alamat di server. Container di sana tidak bisa menjangkau layanan lain di server, dan proses di server tidak bisa membuka Postgres, `:8790`, atau `:1235` lewat IP container. `backup.sh`, `$DC exec`, dan healthcheck tidak memerlukannya (semuanya berjalan di dalam container), dan `smoke.sh` masuk lewat Caddy.

Port publik api (`:8781`) mendengarkan di semua jaringan api, jadi collab juga bisa membukanya, sama seperti `web` di `frontend`. Ini diterima: tanpa sesi login ia tidak mendapat apa pun, dan `X-Forwarded-For` darinya diabaikan.

| Jaringan | Subnet | Alamat tetap |
|---|---|---|
| `frontend` | `172.30.80.0/24` | caddy `172.30.80.10` |
| `collab` | `172.30.81.0/24` | api `172.30.81.2`, collab `172.30.81.3` |
| `collab_edge` | `172.30.82.0/24` | collab `172.30.82.3`, caddy `172.30.82.10` |
| `backend` | `172.30.83.0/24` | - |

collab tidak punya akses internet dan tidak punya volume. Karena api beralamat tetap, `$DC run ... api ...` gagal (`Address already in use`) selama api berjalan: pakai `exec` saat api berjalan, `run --rm --no-deps` hanya saat api dihentikan.

**Port api tidak boleh dipublikasikan** ke host (jangan tambah `ports:` pada service `api`). Kalau port api terbuka, siapa pun bisa mengirim `X-Forwarded-For` palsu dan melewati rate limit. Bila subnet bentrok dengan jaringan lain di VPS, ubah subnet, semua alamat tetap di subnet itu (`ipv4_address`, `INTERNAL_HTTP_ADDR`, `COLLAB_INTERNAL_URL`, `BIND`, `INTERNAL_BIND`, `API_INTERNAL_URL`), **dan** `TRUSTED_PROXIES` bersamaan.

Container `api`, `web`, dan `collab` berjalan dengan `no-new-privileges` dan `cap_drop: ALL` (collab juga dengan filesystem hanya-baca); api memakai user non-root (uid 65532) dan direktori `/data/uploads` sudah dimiliki user itu. Lampiran disimpan di `UPLOAD_DIR` (`/data/uploads`, volume `uploads`); bila `UPLOAD_DIR` diisi tetapi foldernya tidak ada atau tidak bisa ditulis user itu, api menolak start (sebelum migrasi) dengan pesan log yang jelas. `UPLOAD_DIR` kosong mematikan lampiran.

## Di belakang reverse proxy (nginx host)

Pakai varian ini bila port 80/443 di server sudah dipegang reverse proxy lain (mis. nginx host dengan sertifikat certbot, di belakang Cloudflare). Caddy tidak lagi mengurus TLS: ia hanya melayani HTTP biasa di port loopback, dan nginx yang menerima https.

- `compose.behind-proxy.yml` (dipakai **bersama** `compose.prod.yml`): Caddy hanya membuka `127.0.0.1:${PROXY_PORT:-8787}` (port 80/443 bawaan dihapus), memakai `deploy/Caddyfile.behind-proxy`, dan `TRUSTED_PROXIES` api menjadi `172.30.80.10/32,172.30.80.1/32` (Caddy + gateway jaringan `frontend`); collab mendapat gateway yang sama di `TRUSTED_PROXIES`-nya.
- `deploy/Caddyfile.behind-proxy`: sama dengan `deploy/Caddyfile` (filter log, header, rute), tetapi `http://{$DOMAIN}` tanpa sertifikat, dan `trusted_proxies` = gateway `172.30.80.1`. Ubah keduanya bersamaan bila subnet diganti.
- `deploy/nginx-behind-proxy.conf.example`: contoh vhost nginx untuk domain yang lewat Cloudflare.

Rantai IP klien (rate limit per IP harus melihat IP asli, dan tidak boleh bisa dipalsukan):

1. Cloudflare mengirim IP pengunjung di `CF-Connecting-IP`. nginx (`real_ip_header` + `set_real_ip_from` rentang IP Cloudflare) hanya memakai header itu bila koneksi datang dari Cloudflare; klien yang langsung ke IP server tetap tercatat dengan IP-nya sendiri.
2. nginx **menimpa** `X-Forwarded-For` dengan `$remote_addr` (bukan `$proxy_add_x_forwarded_for`), jadi header palsu dari klien terbuang.
3. nginx masuk ke Caddy lewat port loopback yang dipublikasikan Docker, sehingga Caddy melihat gateway `172.30.80.1` sebagai peer. Hanya dari peer itu Caddy mempertahankan `X-Forwarded-For` (lalu menambahkan gateway di belakangnya).
4. API mempercayai Caddy dan gateway, membaca header dari kanan, dan mendapat IP yang ditulis nginx.

Konsekuensinya: proses apa pun **di server itu sendiri** yang bisa membuka `127.0.0.1:8787` (atau IP container secara langsung) dapat memalsukan `X-Forwarded-For` dan melewati rate limit per IP. Varian ini cocok bila pengguna shell di server dipercaya. Jangan memakainya di server yang akun shell-nya dipakai bersama orang atau layanan yang tidak dipercaya, dan pertimbangkan pengerasan opsional di bawah (port 443 hanya untuk Cloudflare).

Cloudflare harus memakai mode SSL **Full** atau **Full (strict)** (strict butuh sertifikat yang valid di origin: Let's Encrypt atau Cloudflare Origin CA). Mode **Flexible** menyambung ke origin lewat http, nginx membalas redirect ke https, dan browser terjebak redirect loop.

Request yang datang dari Cloudflare tanpa `CF-Connecting-IP` (seharusnya tidak terjadi) tercatat dengan IP edge Cloudflare, jadi berbagi satu kuota rate limit dengan request lain dari edge yang sama. Ini dapat diterima: akibatnya hanya rate limit yang lebih ketat, bukan celah.

Pengerasan opsional: siapa pun yang tahu IP server bisa langsung ke port 443 tanpa lewat WAF/proteksi DDoS Cloudflare (rate limit tetap berlaku per IP aslinya). Untuk menutupnya, batasi port 443 di firewall hanya untuk rentang IP Cloudflare, atau aktifkan **Authenticated Origin Pulls** (nginx `ssl_verify_client` dengan sertifikat CA origin-pull Cloudflare).

`.env` sama seperti biasa, ditambah `PROXY_PORT=8787` (opsional; `HTTP_PORT`/`HTTPS_PORT` tidak dipakai). Pakai `$DC` versi reverse proxy (kedua file) untuk **semua** perintah, lihat [Perintah compose](#perintah-compose-dc).

```bash
DC="docker compose -f compose.prod.yml -f compose.behind-proxy.yml --env-file .env"
$DC up -d --build
$DC ps
# Cek lokal sebelum nginx dipasang (Host harus sama dengan DOMAIN)
curl -sS -H 'Host: pm.example.co.id' http://127.0.0.1:8787/api/healthz
```

Memasang vhost nginx (sebagai root):

```bash
# 1. Sertifikat dulu (atau pakai Cloudflare Origin CA dan sesuaikan path-nya)
certbot certonly --nginx -d pm.example.co.id
# 2. Salin contoh, ganti domain dan port (8787 = PROXY_PORT)
sed -e 's/pm\.example\.co\.id/DOMAIN_KAMU/g' deploy/nginx-behind-proxy.conf.example \
  > /etc/nginx/sites-available/DOMAIN_KAMU
ln -s /etc/nginx/sites-available/DOMAIN_KAMU /etc/nginx/sites-enabled/
# 3. Pastikan `map $http_upgrade $connection_upgrade` sudah ada tepat satu kali
grep -rn 'map $http_upgrade' /etc/nginx/
nginx -t && systemctl reload nginx
# 4. Dari luar server
deploy/smoke.sh https://DOMAIN_KAMU
```

Vhost contoh mematikan `access_log` dan menurunkan `error_log` ke `crit`, karena log error nginx level `error` memuat baris request (URL bertoken). Rentang IP Cloudflare di contoh diambil dari <https://www.cloudflare.com/ips-v4> dan `/ips-v6`; periksa lagi sesekali.

### Pindah domain

Untuk memindahkan aplikasi ke domain baru tanpa mematikan tautan lama (hanya varian di belakang reverse proxy):

1. Arahkan DNS domain baru ke server, pasang sertifikat dan vhost nginx untuknya (seperti di atas). **Biarkan vhost domain lama**: ia tetap meneruskan ke `127.0.0.1:8787` dengan `Host` aslinya.
2. Di `.env`: `DOMAIN` dan `BASE_URL` menjadi domain baru, `REDIRECT_DOMAIN` domain lama (tanpa `https://`; tidak boleh sama dengan `DOMAIN`). `APP_NAME`: hapus, atau isi `Flow` bila `.env` masih memuat `pm-app`.
3. `$DC up -d --build`, lalu `deploy/smoke.sh https://DOMAIN_BARU` dan `curl -sI https://DOMAIN_LAMA/p/X | grep -i '^location'`.

Domain lama menjawab 308 ke path yang sama di domain baru, dengan `Referrer-Policy: no-referrer`; URL tidak dicatat di log. Yang perlu diketahui:

- Sesi login tidak ikut pindah: semua orang masuk sekali lagi. Tema, draf, dan pengaturan yang disimpan browser per domain juga mulai dari awal.
- Skrip dengan token API harus diganti ke domain baru: kebanyakan klien HTTP membuang header `Authorization` saat dialihkan ke host lain.
- Email yang sudah terkirim tetap bekerja lewat redirect. Sertifikat dan DNS domain lama harus tetap ada selama tautan lama ingin hidup.
- Tanpa `REDIRECT_DOMAIN` tidak ada yang berubah.


**Sebelum dan sesudah pindah**
- Backup dan titik rollback dulu, termasuk salinan `.env` (`umask 077; cp .env ../pm-app-env.sebelum`). Rollback harus mengembalikan `.env` juga: kode lama dengan `DOMAIN` baru membuat domain lama menjadi halaman kosong.
- Minta tim menutup semua tab Halaman. Tab lama tidak bisa menyimpan setelah pindah (POST dan WebSocket dijawab 308), jadi ketikan yang belum tersinkron bisa hilang.
- `BASE_URL` juga dibaca `collab`: buat ulang semuanya dengan `$DC up -d`, jangan hanya api dan web.
- Domain di belakang Cloudflare: matikan header keamanan bawaan zona (Managed Transforms "Add security headers") atau samakan HSTS-nya; kalau tidak, header dari Caddy tertimpa dan `smoke.sh` gagal di cek HSTS dan `Referrer-Policy`.

## Update (restart bergulir)

```bash
cd pm-app
git fetch && git checkout <tag-atau-commit>   # worktree detached: bukan `git pull`
$DC up -d --build --no-deps api   # migrasi jalan otomatis
$DC up -d --build --no-deps collab
$DC up -d --build --no-deps web
deploy/smoke.sh https://pm.example.co.id
```

Pengecualian: update pertama yang membawa collab **harus** lewat `$DC down`, lihat [Langsung dari Fase 2 ke Fase 3](#langsung-dari-fase-2-ke-fase-3).

Satu container per service, jadi tiap restart ada jeda beberapa detik (Caddy membalas 502). API menerima SIGTERM, menyelesaikan request, menutup WebSocket dengan kode 1001, lalu menghentikan worker; browser tersambung ulang otomatis dan memuat ulang data bila perlu. Job latar (auto-close, antrean email) aman bila dua instance api sempat berjalan bersamaan. Lakukan update di luar jam sibuk dan jalankan backup dulu.

Yang dialami orang yang sedang mengedit Halaman:

- **api restart:** sambungan ke collab tetap hidup dan mengetik tetap bisa. collab menahan perubahan di memori dan menyimpannya begitu api kembali.
- **collab restart:** collab menyimpan semua perubahan yang tertunda (paling lama 20 detik), lalu berhenti. Tab tersambung lagi sendiri; ketikan selama terputus tersimpan di tab dan dikirim setelah tersambung. Yang bisa hilang hanya ketikan di tab yang **ditutup** selagi terputus.
- Karena itu jangan menghentikan api dan collab bersamaan dengan `docker stop`; `$DC stop` dan `$DC down` sudah menghentikan collab lebih dulu.

## Update ke Fase 1.1

Update ini menjalankan migrasi `0007`–`0011` (otomatis saat api start). Ikuti checklist ini **berurutan**, di folder repo, di luar jam sibuk.

1. **Pakai `$DC` yang benar** untuk varian server ini, dan pakai untuk **semua** perintah di bawah. Di belakang reverse proxy itu **kedua** file compose (lihat [Perintah compose](#perintah-compose-dc)).
2. **Catat commit yang sedang berjalan** (dibutuhkan untuk rollback): `git rev-parse HEAD > ../pm-app-pra-1.1.commit`
3. **Backup database** ke folder tersendiri, supaya tidak ikut dihapus rotasi 14 hari backup harian:
   ```bash
   BACKUP_DIR=backups/pra-fase-1-1 deploy/backup.sh
   ```
   Harus berakhir dengan `backup ok: ...`. Tanpa backup ini **tidak ada jalan kembali** ke Fase 1.
4. **Cek bentuk data riwayat status.** Migrasi `0008` menyalin riwayat status dari log aktivitas; baris yang bentuknya rusak membuat migrasi gagal dan api tidak bisa start. Hasilnya **harus `0`** sebelum lanjut (bila bukan 0, jangan update; laporkan ke pengembang):
   ```bash
   $DC exec -T db psql -U pm -d pm -c "SELECT count(*) FROM activities
     WHERE kind = 'status_changed' AND item_id IS NOT NULL
       AND (    data->'from'->>'id' ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}\$'
            AND data->'to'->>'id'   ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}\$'
            AND data->'from'->>'name' IS NOT NULL AND data->'from'->>'category' IS NOT NULL
            AND data->'to'->>'name'   IS NOT NULL AND data->'to'->>'category'   IS NOT NULL
           ) IS NOT TRUE;"
   ```
5. **Update: api dulu, baru web** (seperti [Update (restart bergulir)](#update-restart-bergulir)):
   ```bash
   git fetch && git checkout <tag-atau-commit-Fase-1.1>   # server memakai worktree detached: sebut commit/tag-nya, jangan `git pull`
   $DC up -d --build --no-deps api   # migrasi 0007–0011 jalan di sini
   $DC logs --tail=50 api            # tidak boleh ada error migrasi / restart berulang
   $DC up -d --build --no-deps web
   deploy/smoke.sh https://pm.example.co.id
   ```
   Bila api gagal start karena migrasi (log berisi `migrate`/`dirty`, container restart terus): **jangan perbaiki database dengan tangan**. Lakukan [Rollback](#rollback-dari-fase-11-ke-fase-1) di bawah.
6. **Umumkan ke tim: muat ulang semua tab pm-app yang masih terbuka.** Tab yang dibuka sebelum update masih memakai aplikasi lama: judul, status, dan isian lain tetap bisa diubah, tetapi deskripsi task tidak bisa disimpan (muncul pesan "Aplikasi sudah diperbarui. Muat ulang halaman untuk menyunting deskripsi.").
7. **Kirim satu email uji** (bila `SMTP_HOST` diisi), mis. **Lupa password** di halaman login ke alamat Anda sendiri. Pastikan email sampai, lalu cek antrean:
   ```bash
   $DC exec db psql -U pm -d pm -c "SELECT created_at, kind, status, attempts, last_error FROM email_outbox ORDER BY created_at DESC LIMIT 5;"
   ```
   Baris terbaru harus `sent`. Ini satu-satunya uji jalur SMTP 587 + STARTTLS di server sungguhan.

Perubahan yang terlihat setelah update:

- Papan kini memuat ringkasan kartu tanpa isi deskripsi; deskripsi dimuat saat panel task dibuka. Data tidak berubah, hanya bentuk respons.
- Admin bisa mengubah peran anggota (Pengaturan › User). Menurunkan admin menjadi anggota juga membatalkan undangan yang ia kirim dan belum dipakai, sama seperti menonaktifkan.
- Preferensi email kini per jenis notifikasi (kolom `users.email_notify_kinds`, migrasi 0010), dan kolom itulah yang berlaku setelah update. Anggota yang sebelumnya menyalakan email sekarang hanya menerima email untuk penugasan, mention, dan balasan pemohon secara default; komentar dan perubahan status bisa dinyalakan lagi di Pengaturan > Notifikasi. Anggota yang sebelumnya mematikan email tetap tidak menerima email apa pun. Kolom lama `users.email_notifications` masih diisi (`true` bila minimal satu jenis aktif) untuk klien yang masih membacanya, dan dihapus di Fase 3 (migrasi `0024`). Kolom ini **tidak** membuat rollback ke Fase 1 aman; lihat di bawah.

### Rollback dari Fase 1.1 ke Fase 1

Rollback berarti **memulihkan backup pra-update DAN mengembalikan KEDUA image (api dan web)** ke commit Fase 1. Tidak ada jalan pintas:

- image api Fase 1 tidak mengenal migrasi `0007`–`0011`, sehingga gagal start terhadap database yang sudah di-update ("no migration found for version N", crashloop);
- web 1.1 terhadap api Fase 1 tidak bisa menyimpan deskripsi (api lama menolak field `expected_description_rev`), jadi web juga harus mundur.

**Semua data yang ditulis sejak update hilang** (task, komentar, perpindahan status, akun baru, dst.). Karena itu putuskan rollback secepatnya.

```bash
cd pm-app
$DC stop api web
git checkout "$(cat ../pm-app-pra-1.1.commit)"   # commit dari langkah 2
$DC build api web                                # image Fase 1
```

Lalu pulihkan database dan uploads persis seperti bagian [Restore](#restore) (mulai dari `dropdb`), **termasuk `admin after-restore`**, dengan file dari langkah 3: `backups/pra-fase-1-1/pm-<tanggal>.dump` dan, di perintah `tar`, `/backup/pra-fase-1-1/uploads-<tanggal>.tgz`. Perintah terakhirnya (`$DC up -d`) menyalakan image Fase 1. Jalankan `deploy/smoke.sh`, lalu minta tim memuat ulang semua tab. Untuk maju lagi ke Fase 1.1 nanti, ulangi checklist dari langkah 1 (`git fetch && git checkout <tag-atau-commit>`).

Image api yang dibangun dari rilis Fase 1.1 dan sesudahnya (bukan image Fase 1) boleh berjalan terhadap database yang sudah dimigrasi oleh versi yang lebih baru: api mencatat peringatan (`database schema is newer than this binary's migrations`) dan melewati migrasi, selama migrasi yang lebih baru itu hanya aditif. Ini untuk update berikutnya, bukan untuk kembali ke Fase 1.

## Update ke Fase 2

Update ini menjalankan migrasi `0012`–`0023` (otomatis saat api start; database Fase 1.1 berada di `0011`, jadi semuanya jalan berurutan). Ikuti checklist yang sama dengan [Update ke Fase 1.1](#update-ke-fase-11), **berurutan**, di folder repo, di luar jam sibuk.

1. **Pakai `$DC` yang benar** untuk varian server ini, untuk **semua** perintah (di belakang reverse proxy: **kedua** file compose).
2. **Catat commit yang sedang berjalan** (untuk rollback): `git rev-parse HEAD > ../pm-app-pra-2.commit`
3. **Backup** ke folder tersendiri: `BACKUP_DIR=backups/pra-fase-2 deploy/backup.sh`. Harus berakhir dengan `backup ok: ...` (database **dan** volume `uploads`). Periksa arsip uploads terbaca: `tar tzf backups/pra-fase-2/uploads-<tanggal>.tgz | head`. Tanpa backup ini tidak ada jalan kembali ke Fase 1.
4. **Cek pemilik volume uploads.** Api Fase 2 menolak start bila `UPLOAD_DIR` tidak bisa dipakai. Hasil harus `65532:65532 ...`:
   ```bash
   docker run --rm -v pm-app_uploads:/data alpine:3 stat -c '%u:%g %a' /data
   # bila bukan 65532:65532:
   docker run --rm -v pm-app_uploads:/data alpine:3 chown -R 65532:65532 /data
   ```
5. **Update: api dulu, baru web:**
   ```bash
   git fetch && git checkout <tag-atau-commit-Fase-2>
   $DC up -d --build --no-deps api   # migrasi 0012–0023 jalan di sini
   $DC logs --tail=50 api            # tidak boleh ada error migrasi / restart berulang
   $DC up -d --build --no-deps web
   deploy/smoke.sh https://pm.example.co.id
   ```
   `smoke.sh` kini juga memeriksa `GET /api/search` dan `GET /api/attachments/<id>` tanpa sesi harus `401`. Bila api gagal start karena migrasi: **jangan perbaiki database dengan tangan**; lakukan rollback di bawah. Bila log berisi `UPLOAD_DIR is not usable`: perbaiki pemilik volume seperti langkah 4 lalu `$DC up -d api`; **jangan rollback**.
6. **Umumkan ke tim: muat ulang semua tab pm-app yang masih terbuka.** Tab lama menampilkan "Versi baru pm-app sudah tersedia…"; muat ulang supaya memakai aplikasi Fase 2.
7. **Kirim satu email uji** (bila `SMTP_HOST` diisi) seperti di langkah 7 Fase 1.1, dan cek `email_outbox`.

Memori api: compose kini memberi api `mem_limit: 1g` (`memswap_limit` sama, tanpa swap) dan `GOMEMLIMIT=768MiB` (`compose.prod.yml`, berlaku juga untuk varian reverse proxy karena file itu hanya menimpa `TRUSTED_PROXIES`). Pratinjau lampiran gambar mendekode gambar dengan anggaran 512 MiB; gambar di atas anggaran tidak dapat thumbnail, filenya tetap tersimpan. Bila server punya RAM kecil, sesuaikan keduanya bersama (`GOMEMLIMIT` < `mem_limit`).

Lampiran disimpan di volume `uploads` (`/data/uploads` di container api) dan sudah termasuk dalam `deploy/backup.sh`. Blob ditulis mode 0600 dan foldernya 0700, milik uid api (65532).

### Kuota lampiran dan ruang disk

Batas yang dipasang api (nilainya di `api/internal/attachments/quota.go`):

| Batas | Nilai | Jawaban |
|---|---|---|
| Ukuran per file | 20 MiB | 413 `file_too_large` |
| Lampiran per task | 50 | 409 `too_many_attachments` |
| Unggahan berjalan bersamaan per user | 3 | 429 `too_many_uploads` |
| Unggahan per user | 30 per 10 menit | 429 `rate_limited` + `Retry-After` |
| Byte per user | 2 GiB per 24 jam bergulir (lampiran yang dihapus dalam 24 jam itu tetap dihitung, blobnya masih di disk) | 413 `quota_exceeded` |
| Total per proyek | 20 GiB | 413 `project_quota_exceeded` |
| Sisa disk volume uploads | minimal 1 GiB | 507 `storage_full` |

Batas jumlah dan laju dihitung per proses api; kuota byte dicek di database di bawah kunci, jadi berlaku juga dengan beberapa instance.

**Volume `uploads` sebaiknya terpisah atau berbatas ukuran.** Secara bawaan volume bernama `pm-app_uploads` ada di filesystem yang sama dengan volume Postgres (dan biasanya dengan folder `backups/`). Kuota di atas membatasi tiap user dan proyek, tetapi totalnya tetap bisa menghabiskan disk bersama; bila itu terjadi, Postgres kehabisan ruang untuk WAL, autovacuum, dan `pg_dump`. Pilihan:

- taruh uploads di disk atau partisi sendiri (mis. `/srv/pm-uploads`, XFS/LVM dengan kuota) lewat override compose, misalnya `volumes: uploads: { driver: local, driver_opts: { type: none, o: bind, device: /srv/pm-uploads } }`. Folder itu harus dimiliki `65532:65532` dengan mode 700. Untuk memindah data lama: hentikan api, salin isi volume lama ke folder baru dengan `tar` sebagai `65532:65532` (seperti di [Restore](#restore)), lalu nyalakan api;
- atau pantau sisa disk host (alarm di bawah ~20%), karena api baru menolak unggahan saat sisa volume uploads di bawah 1 GiB.

**Backup memperbesar kebutuhan ruang.** `backup.sh` menyimpan tarball uploads harian **penuh** selama `RETENTION_DAYS` (14): setiap 1 GiB lampiran memakan sekitar 15 GiB di folder backup. Simpan `backups/` di disk lain atau kecilkan `RETENTION_DAYS` bila ruangnya tidak cukup.

Pemeriksaan sebelum rilis (belum ada CI): jalankan `govulncheck ./...` di folder `api/` dan perbaiki temuan yang relevan sebelum membangun image.

### Rollback dari Fase 2

Urutan: **web dulu, baru api.**

```bash
git checkout "$(cat ../pm-app-pra-2.commit)"   # commit dari langkah 2 (harus Fase 1.1 dengan Task 15)
$DC up -d --build --no-deps web
$DC up -d --build --no-deps api
deploy/smoke.sh https://pm.example.co.id
```

Lalu minta tim memuat ulang semua tab pm-app.

- **Api ke image Fase 1.1** hanya boleh bila image itu memuat Fase 1.1 Task 15 (`db.Migrate` mengizinkan database yang lebih baru: api mencatat `database schema is newer than this binary's migrations` dan melewati migrasi). Image 1.1 lebih lama dari Task 15 crashloop pada database `0023`.
- **Api ke image Fase 1** tidak bisa dengan database yang sudah dimigrasi: wajib **restore backup pra-update** dan kembalikan kedua image, persis seperti [Rollback dari Fase 1.1 ke Fase 1](#rollback-dari-fase-11-ke-fase-1) (pakai `backups/pra-fase-2/` dan `../pm-app-pra-2.commit`; semua data sejak update hilang).
- **Penurunan yang diterima selama api 1.1 berjalan di database `0023`:** task yang diarsipkan dan task intake muncul kembali di papan; tidak ada pencarian, lampiran, atau siklus; login dan notifikasi tetap normal (berkat trigger `0013` yang menjaga kolom `email_notifications`, selama database belum di `0024`).
- **Rekonsiliasi pada start Fase 2 berikutnya** (lalu tiap jam, di awal job `auto-archive`), semuanya sebagai "Sistem":
  - task terarsip yang berstatus kategori terbuka dikembalikan ke papan;
  - permintaan intake yang dipindah di papan 1.1 diterima ke papan di status tempatnya sekarang (aktivitas `intake_accepted`): yang menunggu/ditunda tetapi kini di luar Backlog/Belum Mulai (mis. sedang dikerjakan, Menunggu Konfirmasi, Selesai), dan yang ditolak tetapi kini di luar Dibatalkan. Permintaan yang pindah karena admin Fase 2 menghapus statusnya tetap di Intake;
  - keanggotaan modul milik task yang dihapus di 1.1 dibuang, dan baris lampiran milik task yang sudah dihapus disapu.

## Update ke Fase 3

### Langsung dari Fase 2 ke Fase 3

Satu checklist untuk semuanya, dari Fase 2 (database `0023`) **atau** dari rilis 3a (`0026`). Jangan menjalankan langkah per tahap satu per satu. Migrasi yang belum ada jalan sekaligus saat api start, dan rollback kembali ke versi yang berjalan sebelum checklist ini. Yang dibawa tiap tahap:

| Tahap | Migrasi | Baru di `.env` | Rincian |
|---|---|---|---|
| 3a | `0024`-`0026` | - | [3a: tampilan dan analitik](#3a-tampilan-dan-analitik) |
| 3b | `0027` | tiga [rahasia collab](#rahasia-collab) | [Halaman dan collab](#halaman-dan-collab) |
| tautan publik, Halaman umum | `0028`-`0029` | - | [Tautan publik halaman](#tautan-publik-halaman), [Halaman umum](#halaman-umum) |
| 3c | `0030`-`0033` | - (opsional `WEBHOOK_ALLOW_HOSTS`) | [Token API, webhook, dan impor](#token-api-webhook-dan-impor) |

**Setelah update ini, kembali ke Fase 1.1 tidak mungkin lagi** tanpa restore backup pra-Fase 2: migrasi `0024` menghapus kolom yang masih dibaca image 1.1.

> **Update ini tidak bisa bergulir: seluruh stack dimatikan sekitar 1-2 menit.** Subnet jaringan `backend` kini dipatok, dan Docker tidak bisa mengubah subnet jaringan yang sudah ada; jaringan itu harus dihapus selagi `db` dan `api` tidak menempel padanya. Yang dilakukan compose bila Anda tetap memakai `up -d --no-deps api` bergantung pada versinya:
>
> | `docker compose version` | Akibat |
> |---|---|
> | sebelum 2.31 | subnet lama tetap dipakai, tanpa pesan |
> | 2.31 - 5.6 | api dihentikan, lalu gagal karena `db` masih menempel (`network ... has active endpoints`): **situs mati** |
> | 5.7 ke atas | peringatan `network "pm-app_backend" config has changed but it is still used by db`; subnet lama tetap dipakai |
>
> Di semua kasus data aman, dan obatnya sama: `$DC down` lalu `$DC up -d`.

> **Jangan pernah menambahkan `-v` atau `--volumes` pada `down`.** `down` menghapus container dan jaringan saja. Database (`pm-app_pgdata`), lampiran (`pm-app_uploads`), dan sertifikat ada di volume bernama dan tetap ada. `down -v` menghapus semuanya tanpa bertanya.

Ikuti **berurutan**, di folder repo, di luar jam sibuk, dengan `$DC` yang benar untuk server ini. Langkah 1-7 dikerjakan selagi situs tetap berjalan.

**Bila harus mengulang:** selama `down` (langkah 8) belum dijalankan, mulai lagi dari langkah 1. **Sesudah `down`, ulangi dari langkah 8, bukan dari 1:** database mungkin sudah dimigrasi, jadi backup baru bukan lagi backup pra-update.

**Bila batal sesudah langkah 6** (belum `down`), situs masih menjalankan versi lama dan `down` tidak perlu. Kembalikan saja kode dan tag image, supaya perintah `$DC` berikutnya tidak memasang versi baru:

```bash
git checkout "$(cat ../pm-app-pra-fase-3.commit)"
docker tag pm-app-api:pra-fase-3 pm-app-api:latest
docker tag pm-app-web:pra-fase-3 pm-app-web:latest
```

1. **Simpan titik rollback:** commit dan image dari container yang **sedang berjalan**.
   ```bash
   T=pra-fase-3
   if [ -e "../pm-app-$T.commit" ] || docker image inspect "pm-app-api:$T" >/dev/null 2>&1 || docker image inspect "pm-app-web:$T" >/dev/null 2>&1; then
     echo "Titik rollback $T SUDAH ADA (commit $(cat "../pm-app-$T.commit" 2>/dev/null || echo '?')), tidak ditimpa."
   else
     docker tag "$(docker inspect -f '{{.Image}}' pm-app-api-1)" "pm-app-api:$T" &&
     docker tag "$(docker inspect -f '{{.Image}}' pm-app-web-1)" "pm-app-web:$T" &&
     git rev-parse HEAD > "../pm-app-$T.commit" && echo "Titik rollback $T: $(cat "../pm-app-$T.commit")"
   fi
   ```
   - Saat pertama kali: pastikan commit itu memang versi yang sedang berjalan (`git log -1`). Bila folder repo sudah terlanjur di-checkout ke versi baru, isi file itu dengan commit yang lama.
   - `SUDAH ADA` dengan nomor commit, saat mengulang update yang gagal: benar, lanjutkan ke langkah 2.
   - `SUDAH ADA (commit ?)`: titik ini tidak bisa dipakai untuk rollback. Hapus dengan perintah di bawah, lalu ulangi langkah 1 (hanya selama versi lama masih berjalan).
   - Hapus hanya dengan sengaja: setelah Fase 3 berjalan baik (mis. dua minggu), atau bila titik itu sisa update lama dan versi yang berjalan sekarang lebih baru: `rm ../pm-app-pra-fase-3.commit; docker rmi pm-app-api:pra-fase-3 pm-app-web:pra-fase-3`.
2. **Periksa ruang disk.** Sisa minimal **5 GB + ukuran database + ukuran uploads** (backup ditambah tiga image baru). Postgres memakai disk yang sama: disk penuh menghentikan database. Bila kurang, berhenti di sini.
   ```bash
   df -h . "$(docker info -f '{{.DockerRootDir}}')"
   $DC exec -T db psql -U pm -d pm -Atc "SELECT pg_size_pretty(pg_database_size('pm'))"
   docker run --rm -v pm-app_uploads:/data:ro alpine:3 du -sh /data
   ```
3. **Isi variabel `.env` yang baru sebelum checkout** (tabel di atas). Untuk 3b: perintah di [Rahasia collab](#rahasia-collab), hasilnya harus `3`; lewati bila `.env` sudah memuatnya. Urutannya penting: setelah checkout, tanpa rahasia ini tidak ada perintah `$DC` yang jalan, termasuk backup harian. Versi lama mengabaikan variabel ini.
4. **Periksa versi Docker dan subnet.** Engine harus **28.0 atau lebih baru**; di versi lama jaringan tidak bisa dibuat setelah `down`. Dari subnet `172.30.x`, hanya `pm-app_frontend` yang boleh muncul:
   ```bash
   docker version --format '{{.Server.Version}}'
   docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}' | grep -E ' 172\.30\.'
   ip route | grep -E '^172\.(30|16\.0\.0/12)'     # hanya 172.30.80.0/24
   ```
5. **Backup** ke folder tersendiri: `BACKUP_DIR="backups/pra-fase-3/$(date +%F-%H%M)" deploy/backup.sh`. Harus berakhir dengan `backup ok: ...`. Foldernya baru untuk tiap percobaan; catat namanya.
6. **Ambil kode baru dan bangun image** (situs lama tetap berjalan; butuh beberapa menit):
   ```bash
   git fetch && git checkout <tag-atau-commit-Fase-3>
   $DC config -q          # tidak boleh mencetak apa pun
   $DC build api web collab
   ```
7. **Pastikan tidak ada sesi database lain.** Migrasi mengunci beberapa tabel sebentar (`users`, `notifications`); backup atau `psql` yang masih terbuka akan terputus oleh `down`, atau menahan kunci itu. Tunggu sampai tidak ada baris `psql`, `pg_dump`, atau transaksi yang sudah lama (koneksi api ber-`application_name` kosong, itu normal). Jangan jalankan ini di sekitar jam cron backup.
   ```bash
   $DC exec -T db psql -U pm -d pm -c "SELECT pid, application_name, state, now() - xact_start AS transaksi, left(query, 60) AS query
     FROM pg_stat_activity WHERE datname = 'pm' AND pid <> pg_backend_pid() ORDER BY xact_start NULLS LAST;"
   ```
8. **Matikan dan nyalakan** (situs mati mulai di sini):
   ```bash
   $DC down               # TANPA -v
   docker volume ls --format '{{.Name}}' | grep '^pm-app_'   # pgdata, uploads, caddy_data, caddy_config harus masih ada
   $DC up -d
   $DC ps                 # db, api, collab: healthy; caddy, web: running
   $DC logs --tail=50 api collab
   ```
   Urutan start diatur compose: db, lalu api (migrasi jalan di sini), lalu collab setelah api sehat.
   - `dependency failed to start: container pm-app-api-1 is unhealthy`: api belum sehat dalam sekitar 70 detik. collab lalu **dibuat tetapi tidak pernah dijalankan**, juga setelah api sehat. Lihat `$DC logs api`. Bila migrasinya hanya lama, tunggu sampai `$DC ps` menunjukkan api `healthy`, lalu jalankan **`$DC up -d` sekali lagi**.
   - `Pool overlaps with other one on this address space`: ada jaringan lain di subnet itu (langkah 4). Belum ada yang berubah di database. Hapus jaringan yang bentrok, atau rollback.
   - api gagal karena migrasi: **jangan perbaiki database dengan tangan**; rollback.
   - Hanya collab yang tidak sehat: tidak perlu rollback. Halaman terbuka dalam mode baca dan bagian lain normal; periksa `$DC logs collab`.
9. **Periksa:**
   ```bash
   docker network inspect pm-app_backend --format '{{(index .IPAM.Config 0).Subnet}} {{.Options}}'   # 172.30.83.0/24 ... isolated
   $DC exec -T collab node dist/healthcheck.js && echo sehat
   # Caddy tidak boleh menjangkau listener internal api: harus "timed out" atau "unreachable", BUKAN "401 Unauthorized"
   $DC exec -T caddy wget -O- -T 3 http://172.30.81.2:8790/
   # Jaringan internal tidak punya alamat di server: tidak boleh mencetak apa pun
   ip -4 addr | grep -E '172\.30\.8[123]\.'
   # collab tidak boleh menjangkau server: harus GAGAL
   $DC exec -T collab nc -w 3 172.30.82.1 443 </dev/null && echo "SALAH: collab menjangkau server"
   deploy/smoke.sh https://pm.example.co.id
   ```
10. **Varian reverse proxy: tambahkan `location /collab`** dari `deploy/nginx-behind-proxy.conf.example` ke vhost nginx yang sudah terpasang, lalu `nginx -t && systemctl reload nginx`. Tanpa itu edit bersama tetap jalan, tetapi nginx memutus sambungan yang diam lebih dari 60 detik.
11. **Minta tim memuat ulang semua tab pm-app.**

### 3a: tampilan dan analitik

- Migrasi `0024`–`0026` jalan otomatis saat api start (database Fase 2 berada di `0023`). `0024` menghapus kolom lama `users.email_notifications` beserta trigger `0013` yang menjaganya; kunci JSON `email_notifications` di `/api/me` tetap ada (dihitung dari jenis notifikasi). `0025` menambah tata letak tampilan tersimpan Tabel, Kalender, dan Gantt. `0026` tidak mengubah apa pun (hanya berisi hasil pengukuran: analitik tidak butuh indeks baru); halaman Analitik memakai tabel yang sudah ada.
- Tidak ada variabel env baru.
- 3a sendiri tidak mengubah versi protokol realtime (tetap 3): tab yang masih terbuka tetap tersambung. Minta tim memuat ulang tab untuk melihat tampilan baru.
- **Setelah `0024`, rollback ke image Fase 1.1 tidak bisa lagi** (image 1.1 masih membaca kolom yang dihapus). Satu-satunya jalan ke Fase 1.1 adalah restore backup pra-Fase 2.

**Hanya memasang 3a** (tanpa collab) tidak membutuhkan `down`. Catat commit (`git rev-parse HEAD > ../pm-app-pra-3.commit`), backup, lalu **api dulu, baru web**:

```bash
git fetch && git checkout <tag-atau-commit-Fase-3a>
$DC up -d --build --no-deps api   # migrasi 0024–0026 jalan di sini
$DC logs --tail=50 api            # tidak boleh ada error migrasi / restart berulang
$DC up -d --build --no-deps web
deploy/smoke.sh https://pm.example.co.id
```

Bila api gagal start karena migrasi: **jangan perbaiki database dengan tangan**; lakukan rollback di bawah.

### Halaman dan collab

Tahap 3b menambah service **collab**, dua jaringan internal, tiga rahasia, dan migrasi `0027` (tabel `pages` dan kawan-kawan; `notifications.item_id` menjadi boleh kosong). Protokol realtime naik ke 4: tab lama menampilkan "Versi baru pm-app sudah tersedia…" sampai dimuat ulang. Cara memasangnya: [checklist di atas](#langsung-dari-fase-2-ke-fase-3).

**Operasional collab**

- `$DC restart collab` aman selama tab para penulis tetap terbuka.
- `$DC stop collab` mematikan edit bersama saja. Halaman tetap bisa dibaca dan dicari. Yang diketik setelahnya hanya ada di tab penulisnya (tab memperingatkan), jadi umumkan dulu. Periksa dengan `deploy/smoke.sh --no-collab ...`. Nyalakan lagi dengan `$DC start collab` (`$DC up -d` juga menyalakannya).
- **Memori:** `mem_limit: 512m` dengan `NODE_OPTIONS=--max-old-space-size=256` (batas heap V8 sekitar 448 MiB). Di atas 70% heap, collab menolak sambungan baru ("Server sedang sibuk") alih-alih mati. Ubah keduanya bersama.
- **Koneksi database:** `pool_max_conns=20` di `DATABASE_URL`. Jalur collab memakai paling banyak 12 (8 simpan, 4 muat/periksa) dan ikut mengecil bila angka ini dikecilkan.
- **Ruang disk:** satu halaman 128 KiB yang diedit terus-menerus bisa menyimpan sampai sekitar 60 MiB revisi (paling banyak 200 revisi, 30 hari). Mengetik menghasilkan WAL sekitar 60 MiB per penulis per jam; WAL didaur ulang (bawaan `max_wal_size` 1 GB).
- **Opsional:** kompresi WAL mengurangi tulisan ke disk dengan sedikit CPU. Tanpa restart, tersimpan di volume database:
  ```bash
  $DC exec -T db psql -U pm -d pm -c "ALTER SYSTEM SET wal_compression = 'lz4'" -c "SELECT pg_reload_conf()"
  $DC exec -T db psql -U pm -d pm -tc "SHOW wal_compression"     # lz4
  # membatalkan: ALTER SYSTEM RESET wal_compression, lalu pg_reload_conf()
  ```
- **Mengganti ketiga rahasia collab** (bila `.env` bocor, ikuti [Bila .env atau dump bocor](#bila-env-atau-dump-bocor)): `$DC stop collab` (menyimpan dulu dengan rahasia lama), jalankan lagi perintah di [Rahasia collab](#rahasia-collab), lalu `$DC up -d --no-deps api && $DC up -d --no-deps collab`. Tab tersambung lagi sendiri.

### Tautan publik halaman

Tombol **Bagikan** pada Halaman membuat tautan `/s/{token}`: siapa pun yang punya tautan itu bisa membaca halaman tersebut dan sub-halamannya tanpa login. Hanya pembuat halaman atau admin yang bisa menyalakan dan mematikannya. Bila halaman punya sub-halaman, daftarnya (dengan nama pembuat lain) harus dikonfirmasi dulu. Selagi sebuah halaman publik, hanya pembuatnya atau admin yang bisa menaruh halaman di bawahnya (sub-halaman baru, pindah, atau pulihkan); memindahkan atau memulihkan halaman yang **sudah ada** ke bawahnya juga mensyaratkan Anda pembuat halaman yang dipindah itu (atau admin). Pemulihan yang tidak memenuhinya menaruh halaman di tingkat atas. Isi sub-halaman yang sudah ada tetap bisa diedit semua anggota.

- Migrasi `0028` jalan otomatis saat api start. Isinya hanya kolom baru di `pages`; tidak ada variabel `.env` baru dan versi protokol tetap.
- Memasangnya di atas rilis Fase 3: backup, `$DC up -d --build --no-deps api`, lalu `$DC up -d --build --no-deps web`, lalu **`$DC restart caddy`** (Caddyfile berubah; admin API dimatikan, jadi tidak bisa reload), lalu `deploy/smoke.sh https://pm.example.co.id`.
- Kembali ke image sebelumnya aman tanpa menurunkan database: selama versi lama berjalan semua tautan publik mati (404), dan hidup lagi setelah maju lagi. Perkecualian yang perlu diingat: halaman publik yang dihapus **lalu dipulihkan** selama versi lama berjalan tetap publik setelah maju lagi (versi lama tidak mengenal tautan); matikan lewat **Bagikan** atau perintah di bawah.
- Batas untuk pembaca anonim: 60 permintaan per menit per alamat (IPv6 per /64), dan paling banyak 2 dokumen dirender dan 64 permintaan dilayani sekaligus. Hasil render disimpan di memori api per revisi isi; yang tersimpan dan yang sedang dikirim bersama-sama paling banyak 32 MiB, dan pembaca punya 30 detik untuk menerima jawaban. Saat penuh, pembaca mendapat 503 "Halaman sedang ramai dibuka" dengan `Retry-After`.
- Mematikan **semua** tautan publik sekaligus (mis. dump atau backup bocor; token tautan tersimpan apa adanya di database):
  ```bash
  $DC exec -T db psql -U pm -d pm -v ON_ERROR_STOP=1 -c "UPDATE pages SET share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL, version = version + 1 WHERE share_token IS NOT NULL"
  ```
- Halaman mana yang sedang publik:
  ```bash
  $DC exec -T db psql -U pm -d pm -c "SELECT p.title, pr.key, u.email AS dibagikan_oleh, p.shared_at FROM pages p JOIN projects pr ON pr.id = p.project_id LEFT JOIN users u ON u.id = p.shared_by WHERE p.share_token IS NOT NULL ORDER BY p.shared_at"
  ```

### Tautan publik task

Tombol **Bagikan** pada panel task membuat tautan `/s/{token}` untuk satu task. Yang terbaca tanpa login: kunci task, judul, deskripsi, kategori status, tenggat, progres subtask (hanya angka), dan **lampiran task itu** (nama, ukuran, unduhan; termasuk lampiran yang ditambahkan setelah dibagikan). Komentar, aktivitas, nama/id anggota, pemohon, label, nama proyek, dan relasi tidak ikut. Hanya pembuat task atau admin yang bisa menyalakan dan mematikannya. Tautan mati (404) bila dimatikan, task dihapus atau berstatus intake, atau proyek diarsipkan (hidup lagi saat proyek dipulihkan). Task yang diarsipkan tetap bisa dibuka. API token dan MCP tidak bisa membagikan.

- Migrasi `0034` jalan otomatis saat api start: hanya kolom baru di `work_items`; tidak ada variabel `.env` baru. Pasang `api`, lalu `web`, lalu `deploy/smoke.sh`. Caddy tidak perlu di-restart (hanya komentar Caddyfile yang berubah).
- Kembali ke image sebelumnya aman tanpa menurunkan database: selama versi lama berjalan semua tautan task mati, dan hidup lagi setelah maju lagi.
- Lampiran diunduh apa adanya, termasuk metadata di dalam file (mis. lokasi GPS pada foto).
- Batas pembaca anonim: task memakai batas yang sama dengan halaman. Unduhan file: 120 permintaan per menit per alamat, 32 transfer sekaligus (4 per alamat), 128 permintaan berjalan atau menunggu, dan pembaca punya 5 menit per file. Risiko yang diterima: beberapa alamat yang sengaja membaca sangat lambat bisa memenuhi slot unduhan, sehingga unduhan publik lain mendapat 503 sampai slot lepas (aplikasi anggota tidak terpengaruh).
- Mematikan **semua** tautan task sekaligus, dan melihat task mana yang publik:
  ```bash
  $DC exec -T db psql -U pm -d pm -v ON_ERROR_STOP=1 -c "UPDATE work_items SET share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL, version = version + 1 WHERE share_token IS NOT NULL"
  $DC exec -T db psql -U pm -d pm -c "SELECT pr.key || '-' || w.number AS task, w.title, u.email AS dibagikan_oleh, w.shared_at FROM work_items w JOIN projects pr ON pr.id = w.project_id LEFT JOIN users u ON u.id = w.shared_by WHERE w.share_token IS NOT NULL ORDER BY w.shared_at"
  ```

### Halaman umum

Menu **Halaman** di sidebar berisi halaman di luar proyek (notulen, tutorial, pengumuman): semua akun yang login bisa membaca dan menulis; hapus dan tautan publik tetap hanya untuk pembuatnya atau admin. Di database, halaman itu milik satu proyek sistem tersembunyi (`projects.is_system`, nama "Halaman umum", kunci `HALUMUM` atau `HALUMUM2` dst. bila sudah dipakai). API tidak menampilkannya di daftar proyek mana pun dan menolak (403 `system_project`) semua selain halaman.

- Migrasi `0029` jalan otomatis saat api start. Tidak ada variabel `.env` baru dan versi protokol tetap. Pasang `api` dulu, baru `web`.
- **Kembali ke image api sebelumnya** aman tanpa menurunkan database, tetapi proyek sistem itu tampil di sana sebagai proyek publik biasa "📄 Halaman umum". Halamannya bisa dipakai seperti halaman proyek. Jangan membuat task di sana: task itu tersembunyi lagi setelah maju lagi (alur pemohon dan job otomatisnya tetap berjalan, dengan tautan yang tidak bisa dibuka). Mengubahnya jadi privat atau mengarsipkannya gagal (dijaga database). Tautan `/p/HALUMUM/...` yang dibuat selama versi lama (mis. di email mention) tidak terbuka setelah maju lagi; cari halamannya di menu **Halaman**.
- Migrasi turun `0029` menghapus proyek sistem bila kosong; bila berisi halaman atau task, ia tetap ada sebagai proyek biasa dan diambil kembali saat naik lagi.

### Token API, webhook, dan impor

**Memasang di atas Fase 3 yang sudah berjalan** (database `0029`): tidak perlu `down`, tidak ada variabel `.env` wajib, versi protokol tetap. Migrasi `0030`–`0033` hanya menambah tabel, kolom, dan fungsi. Caddy berubah (rute `/mcp`): bangun `api`, `web`, dan `collab`, lalu `$DC up -d` (bukan hanya `restart caddy`, supaya variabel baru terbaca). Jangan memasang selagi `pg_dump` atau `backup.sh` berjalan (migrasi menunggu kunci backup, dan semua penulisan antre di belakangnya).

```bash
git rev-parse HEAD > ../pm-app-pra-3c.commit      # commit yang sedang berjalan
docker tag "$(docker inspect -f '{{.Image}}' pm-app-api-1)" pm-app-api:pra-3c
docker tag "$(docker inspect -f '{{.Image}}' pm-app-web-1)" pm-app-web:pra-3c
BACKUP_DIR="backups/pra-3c/$(date +%F-%H%M)" deploy/backup.sh
git fetch && git checkout <tag-atau-commit-3c>
$DC up -d --build --no-deps api                   # migrasi jalan di sini
$DC logs --tail=50 api
$DC up -d --build --no-deps web
deploy/smoke.sh https://pm.example.co.id
```

**Token API** (Pengaturan › Token API; admin melihat semua di Pengaturan › Semua token; dokumentasi di `/docs/api`):

- Token bekerja sebagai pemiliknya dengan peran anggota, hanya pada endpoint di dokumen OpenAPI. Endpoint admin, collab, sharing, webhook, dan impor selalu 403; `/ws` hanya menerima sesi login (token dijawab 401). Lewat token tidak bisa mengisi data pemohon atau membuat email ke pemohon.
- Token yang dibatasi proyek tidak menjangkau Halaman umum. Token tanpa batas proyek bisa **membaca** Halaman umum (halaman itu memang terbuka untuk semua akun).
- Berlaku 30, 90, atau 365 hari; paling banyak 20 token aktif per pengguna; 600 permintaan/menit per token, 1.200 per pengguna, 30 token salah/menit per IP.
- Token mati bila password pemiliknya diganti (termasuk lewat image lama) atau akunnya dinonaktifkan.
- Cabut darurat: `$DC exec -T api /api admin revoke-tokens --email orang@perusahaan.co.id`. **Tanpa `--email` mencabut token semua pengguna sekaligus, tanpa konfirmasi.** Sesi login tidak ikut dicabut: untuk akun yang dibajak jalankan juga `admin reset-password`.

**Webhook** (Pengaturan proyek › Webhook, khusus admin; paling banyak 10 per proyek):

- Tujuan harus HTTPS ke alamat publik, port 443 atau 8443, tanpa redirect. Loopback, link-local, metadata cloud, dan jaringan `172.30.80.0`–`172.30.83.255` milik stack ini **tidak pernah** bisa dibuka.
- `WEBHOOK_ALLOW_HOSTS` di `.env` membuka alamat privat atau port lain, dan tujuan yang cocok dengannya **juga boleh `http://`** (isi task dan tanda tangan lewat tanpa enkripsi; pakai hanya di jaringan yang Anda percaya): `host`, `host:port`, IP, `[IPv6]:port`, atau CIDR (IPv4 `/16` atau lebih sempit, IPv6 `/48`; lebih lebar butuh `WEBHOOK_ALLOW_BROAD=1`). VM ini juga menjalankan layanan lain, jadi sebut host dan port setepat mungkin: `172.17.0.0/16` misalnya memuat alamat host `172.17.0.1` berikut semua port layanannya. Sesudah mengubah: `$DC up -d --no-deps api`.
- Risiko yang tersisa: URL ke **IP publik server ini sendiri** tetap alamat publik; layanan yang hanya mengandalkan firewall terhadap "dari luar" bisa terjangkau pada port 443/8443.
- Penerima harus memverifikasi tanda tangan lalu deduplikasi `id` (sama dengan `X-PM-Delivery`): pengiriman minimal sekali. Panduan dan contoh kode ada di `/docs/api#webhook`.
- Event ditahan untuk webhook yang tertinggal paling lama 37 hari; sesudah itu webhook menerima `webhook.gap`.
- Rahasia webhook tersimpan apa adanya di database: bila dump bocor, putar rahasia setiap webhook.

**MCP untuk alat AI** (`/mcp`, dilayani `api`; tidak ada service, migrasi, atau variabel `.env` baru):

- Saat memasang: bangun ulang `api`, lalu `$DC restart caddy` (rute `/mcp` baru di Caddyfile), lalu `deploy/smoke.sh`.
- **nginx di host tidak perlu diubah**: `location /` sudah meneruskan `/mcp` berikut header `Authorization`.
- Hanya token API pribadi (scope, batas proyek, dan batas laju sama dengan REST; satu panggilan MCP dihitung satu permintaan). `Origin` selain `BASE_URL` ditolak; tidak ada CORS.
- Hubungkan Claude Code: `claude mcp add --transport http flow https://pm.example.co.id/mcp --header "Authorization: Bearer <token>"`. Contoh klien lain ada di `/docs/api`.
- Alat AI tidak bisa menghapus apa pun, membagikan halaman, mengirim email ke pemohon, atau menulis isi halaman. Membuat halaman kosong lewat MCP (termasuk di Halaman umum, untuk token `write` tanpa batas proyek) tersedia walaupun REST tidak membuka penulisan halaman untuk token.

**Impor Jira/Linear** (menu proyek › Impor, admin): satu impor atau pratinjau sekaligus per server; impor besar menahan penulisan di proyek itu sampai sekitar 1 menit (orang lain melihat "Proyek sedang sibuk"); nama pelapor dari CSV ikut tersimpan di deskripsi task.

**Sesudah restore** di 3c: `admin after-restore` juga men-**jeda semua webhook** dan menampilkan token yang hidup lagi (token yang dicabut sesudah backup aktif kembali); `--revoke-tokens` mencabut semuanya. Api harus berhenti selama perintah berjalan; bila ia keluar dengan error, **jangan** nyalakan api, jalankan lagi (aman diulang). Sebelum melanjutkan sebuah webhook: periksa URL dan pemiliknya, lalu segera putar rahasianya (pemutaran sesudah backup ikut batal). Reset password dari backup lama menghidupkan password lama: untuk akun yang dibajak jalankan `admin reset-password` lagi.

**Kembali ke versi sebelum 3c** (Fase 3 pada database `0029`): database tidak diturunkan.

```bash
git checkout "$(cat ../pm-app-pra-3c.commit)"
docker tag pm-app-api:pra-3c pm-app-api:latest
docker tag pm-app-web:pra-3c pm-app-web:latest
$DC up -d --no-build --no-deps web
$DC up -d --no-build --no-deps api
deploy/smoke.sh https://pm.example.co.id
```

Selama versi lama berjalan: permintaan dengan token ditolak (401, atau 403 untuk penulisan); webhook berhenti dan dilanjutkan dari posisi terakhir sesudah maju lagi (bila pruning versi lama sudah membuang event, penerima mendapat `webhook.gap`); reset password di versi lama **tidak** men-jeda webhook, jadi periksa webhook sesudah maju lagi; menonaktifkan lalu mengaktifkan akun di versi lama tidak mencabut tokennya (diterima). Restore yang dikerjakan dengan image lama pada dump 3c membiarkan webhook aktif: jalankan `admin after-restore` sekali lagi dengan image 3c sebelum api melayani.

### Daftar stakeholder

Pengaturan › Stakeholder (hanya admin mengubah; semua anggota bisa memilih dari daftar saat mengisi Pemohon). Halaman admin lama `/admin/members` dan `/admin/tokens` dialihkan ke tab di Pengaturan.

- Migrasi `0033` jalan otomatis saat api start dan hanya menambah satu tabel (`stakeholders`). Tidak ada variabel `.env` baru. Pasang `api` dulu, baru `web`.
- **Kembali ke image api sebelumnya** aman tanpa menurunkan database: tabelnya diabaikan, dan task menyimpan sendiri nama serta email pemohonnya. Menurunkan `0033` menghapus daftar itu.

### Rollback dari Fase 3

Satu jalan untuk semuanya: kembali ke versi sebelum [checklist update](#langsung-dari-fase-2-ke-fase-3) (Fase 2 atau 3a). Database tidak diturunkan dan tidak ada data yang hilang: image Fase 2 boleh berjalan di database yang lebih baru (api mencatat `database schema is newer than this binary's migrations` dan melewati migrasi; itu normal). Bila hanya edit bersama yang bermasalah, **jangan rollback**: cukup `$DC stop collab`.

Jaringan `backend` berubah lagi, jadi ini pun lewat `down` (mati sekitar 1 menit). Minta tim berhenti mengedit Halaman dan menyalin teks yang belum tersimpan, lalu **berurutan**, dengan checkout Fase 3 yang masih terpasang:

```bash
$DC stop web
$DC stop collab                     # selagi api hidup: perubahan yang tertunda disimpan lewat api
$DC logs --tail=5 collab            # berakhir "collab stopped", tanpa "stopped with unsaved pages"
$DC down                            # TANPA -v; checkout masih Fase 3, jadi kedua jaringan collab ikut terhapus
git checkout "$(cat ../pm-app-pra-fase-3.commit)"
docker tag pm-app-api:pra-fase-3 pm-app-api:latest
docker tag pm-app-web:pra-fase-3 pm-app-web:latest
$DC up -d --no-build
deploy/smoke.sh https://pm.example.co.id
```

Lalu minta tim memuat ulang semua tab pm-app. Untuk maju lagi, ulangi checklist update; titik rollback dan rahasia di `.env` tetap berlaku.

- Bila tag `pra-fase-3` tidak ada, ganti kedua baris `docker tag` dan `up` dengan `$DC up -d --build` (mati beberapa menit lebih lama).
- Bila `down` terlanjur dijalankan setelah checkout, tambahkan `--remove-orphans`, lalu hapus sisanya: `docker network rm pm-app_collab pm-app_collab_edge`.

Yang diterima selama versi lama berjalan, per tahap:

#### 3a

- Tampilan yang disimpan sebagai Tabel, Kalender, atau Gantt tetap ada; web Fase 2 membukanya dalam tata letak bawaan (Papan, atau Daftar di ponsel) dan bisa menandainya sebagai berubah. Filter dan urutannya tidak berubah.
- Kolom `users.email_notifications` tidak kembali (tidak dipakai Fase 2).

Bila yang terpasang **hanya 3a**, `down` tidak perlu; urutannya **web dulu, baru api**:

```bash
git checkout "$(cat ../pm-app-pra-3.commit)"   # commit Fase 2
$DC up -d --build --no-deps web
$DC up -d --build --no-deps api
deploy/smoke.sh https://pm.example.co.id
```

#### collab

- Halaman tidak tersedia (404), tetapi isinya tetap di database. Notifikasi halaman tersembunyi, dan email sebutan di halaman yang masih antre dibatalkan. Izin edit yang tersisa kedaluwarsa sendiri (≤ 12 jam).
- Urutan web, collab, api di atas penting. Api Fase 2 tidak punya listener internal, jadi collab yang dihentikan belakangan tidak bisa menyimpan. Web lama terhadap api baru menampilkan "Versi baru…" terus-menerus; di sini keduanya berganti bersamaan sehingga jendela itu tidak ada. Bila Anda menggantinya satu per satu, jangan biarkan jendela itu lebih dari beberapa menit.

## Update ke pemohon ganda dan audit log

Migrasi `0035`-`0037` jalan otomatis saat api start (database `0034` sebelumnya). Tidak ada variabel `.env` baru, `collab` dan Caddy tidak berubah, tidak perlu `down`.

| Migrasi | Isi |
| --- | --- |
| `0035` | Tabel `item_requesters` dan `confirmation_acks`, diisi dari pemohon yang sudah ada |
| `0036` | Tabel `audit_events` (hanya bisa ditambah), fungsi `audit_prune`, indeks `activities_created_idx` |
| `0037` | Dua indeks `email_outbox` untuk batas email |

**Memasang** (urutan penting: api dulu, web belakangan):

```bash
BACKUP_DIR="backups/pra-pemohon-audit/$(date +%F-%H%M)" deploy/backup.sh
T=pra-pemohon-audit
docker tag "$(docker inspect -f '{{.Image}}' pm-app-api-1)" "pm-app-api:$T"
docker tag "$(docker inspect -f '{{.Image}}' pm-app-web-1)" "pm-app-web:$T"
git rev-parse HEAD > "../pm-app-$T.commit"
git checkout <commit-rilis>
$DC up -d --build --no-deps api
$DC exec -T db psql -U pm -d pm -c "select version, dirty from schema_migrations"   # 37 | f
$DC up -d --build --no-deps web
deploy/smoke.sh https://<domain>
```

- Indeks `activities_created_idx` dibuat tanpa `CONCURRENTLY`: tulis ke `activities` tertahan sekitar 0,6 detik per 1 juta baris. Api sedang restart saat itu, jadi tidak terasa.
- Jendela web lama dengan api baru aman: panel hanya menampilkan pemohon pertama. Web baru dengan api lama **tidak** aman (pemohon tampil kosong, tab Audit kosong). Karena itu api dulu, web belakangan.
- Tidak ada email yang dikirim oleh upgrade. Minta tim memuat ulang tab.

**Rollback** (database tidak diturunkan, api lama berjalan normal di `0037`). Urutan kebalikan: web dulu, lalu api.

```bash
T=pra-pemohon-audit
git checkout "$(cat ../pm-app-$T.commit)"
docker tag pm-app-web:$T pm-app-web:latest && $DC up -d --no-build --no-deps web
docker tag pm-app-api:$T pm-app-api:latest && $DC up -d --no-build --no-deps api
deploy/smoke.sh https://<domain>
```

Selama versi lama berjalan, putaran konfirmasi dengan banyak pemohon bekerja seperti dulu: hanya tautan pemohon **pertama** yang berlaku, dan satu konfirmasi darinya langsung menyelesaikan task. Hindari memulai putaran seperti itu pada masa rollback. Saat versi baru naik lagi, daftar pemohon disamakan otomatis; putaran yang dimulai versi lama tampil "Belum ada tautan" untuk pemohon lain, dan tombol **Kirim ulang** memperbaikinya.

**Yang berubah bagi pengguna dan privasi**
- **Pengaturan → Audit** (admin): kejadian penting dan email keluar, disimpan **12 bulan**, termasuk alamat IP untuk login dan email yang diketik saat login gagal. Tabel hanya bisa ditambah lewat aplikasi; superuser database tetap bisa mematikannya, jadi ini bukan perlindungan terhadap kredensial database yang bocor.
- Email keluar (penerima, subjek, status) kini disimpan 12 bulan: yang terkirim dulu 30 hari, yang gagal dulu tanpa batas. Isi email tetap dibuang setelah terkirim.
- Email konfirmasi untuk pemohon yang ditambahkan di tengah putaran dibatasi 5 per alamat per 24 jam. Yang terlewat tampil "Belum ada tautan", dan **Kirim ulang** dijawab 429 sampai batasnya lewat.
- Restore database: log audit berhenti pada waktu backup.

## Backup harian

`deploy/backup.sh` (umask 077; folder `backups/` mode 700, file 600, karena dump berisi hash password dan token) membuat `backups/pm-YYYY-MM-DD.dump` (pg_dump format custom) dan `backups/uploads-YYYY-MM-DD.tgz` (volume uploads), lalu menghapus file yang lebih tua dari 14 hari. Keluar dengan status non-nol bila ada langkah yang gagal. Backup yang sudah ada **tidak pernah ditimpa**: menjalankannya dua kali sehari ke folder yang sama gagal dengan `already exists`. Cron harian tidak terpengaruh selama backup manual memakai folder sendiri: `BACKUP_DIR="backups/manual/$(date +%F-%H%M)" deploy/backup.sh` (folder seperti ini tidak ikut dibersihkan setelah 14 hari; hapus sendiri). Env opsional: `COMPOSE_PROJECT` (default `pm-app`), `COMPOSE_FILE`, `ENV_FILE`, `BACKUP_DIR` (path relatif diubah jadi absolut), `RETENTION_DAYS`.

`backup.sh` memakai `compose.prod.yml` saja (`COMPOSE_FILE` di sini berarti **satu** path), dan itu aman untuk kedua varian: skrip hanya menjalankan `exec` ke container `db` yang sudah berjalan (tidak membuat ulang container) dan membaca volume `pm-app_uploads`. Jangan mengisi `COMPOSE_FILE` dengan dua path berpemisah `:` untuk skrip ini.

Tarball uploads dibuat dengan `docker run --user 65532:65532` (uid api; lihat `api/Dockerfile`) dan dialirkan ke stdout, sehingga blob lampiran (mode 0600, folder 0700, milik 65532) tetap terbaca dan file hasilnya tetap dimiliki user backup dengan mode 600.

Cron (`crontab -e` sebagai user yang boleh memakai docker), jam 02:30 setiap hari:

```
30 2 * * * /opt/pm-app/deploy/backup.sh >> /var/log/pm-app-backup.log 2>&1
```

Salin folder `backups/` ke tempat lain (mesin lain / object storage); backup di disk yang sama tidak menyelamatkan dari disk rusak.

## Restore

```bash
cd pm-app
$DC stop web collab api   # collab ikut: bila tetap hidup ia menulis isi lama ke database hasil restore
# Database: kosongkan lalu pulihkan
$DC exec -T db dropdb -U pm pm
$DC exec -T db createdb -U pm pm
$DC exec -T db \
  pg_restore -U pm -d pm --no-owner < backups/pm-2026-12-10.dump
# WAJIB setelah restore, sebelum api melayani klien (lihat di bawah)
$DC run --rm --no-deps api admin after-restore
# Uploads
docker run --rm -v pm-app_uploads:/data -v "$PWD/backups:/backup" alpine:3 \
  sh -c 'rm -rf /data/* && tar xzf /backup/uploads-2026-12-10.tgz -C /data && chown -R 65532:65532 /data'
$DC up -d
```

`chown` ke 65532 (uid api) wajib: tanpa itu api tidak bisa membaca/menulis lampiran hasil restore. Dump database dan `uploads-*.tgz` harus berasal dari **backup yang sama** (tanggal sama).

**Restore backup Fase 1 / Fase 1.1 ke server yang menjalankan kode Fase 2:** dump lama tidak punya tabel Fase 2; saat api Fase 2 start, migrasi `0007`–`0023` yang belum ada dijalankan berurutan dan hasilnya sama dengan update biasa. Jadi urutan yang aman: restore, `admin after-restore`, lalu `up -d` seperti di atas. Uploads dari backup Fase 1 kosong (lampiran baru ada sejak Fase 2).

**Halaman:** minta tim **menutup** semua tab Halaman sebelum restore. Tab yang masih terbuka membawa isi terbarunya sendiri dan menggabungkannya kembali ke halaman hasil restore begitu tersambung.

**Bila restore dilakukan karena insiden** (akun dibajak, dump bocor), database hasil restore menghidupkan lagi sesi yang sudah dicabut dan password lama yang sudah diganti. Sebelum `$DC up -d`, ikuti [Bila .env atau dump bocor](#bila-env-atau-dump-bocor).

Nama volume `pm-app_uploads` mengikuti nama project compose (`pm-app`).

**Tautan publik halaman dan task:** `admin after-restore` juga mematikan semua tautan publik, karena tautan yang dimatikan sesudah backup dibuat akan hidup lagi. Bagikan ulang halaman dan task yang masih perlu publik (tautannya baru).

**`admin after-restore` jangan dilewati.** Database hasil restore "mundur" dibanding browser yang masih terbuka: perubahan baru akan memakai nomor urut event yang sama dengan perubahan yang hilang, sehingga browser lama bisa diam-diam menampilkan papan yang basi. Perintah ini menaikkan nomor urut event setiap proyek sebesar 1.000.000, sehingga setiap browser yang terbuka menerima `resync_required` dan memuat ulang papan. Jalankan sekali per restore (menjalankannya dua kali tidak merusak apa pun).

### Bila .env atau dump bocor

Dump berisi hash password, sesi, token undangan serta reset, dan token tautan publik halaman dan task (apa adanya). Dump tidak memuat isi `.env`, tetapi siapa pun yang bisa membaca folder backup biasanya bisa membaca `.env`, jadi ganti semuanya. Saat restore karena insiden, kerjakan ini setelah `admin after-restore` dan **sebelum** `$DC up -d`.

```bash
# 1. Hentikan aplikasi; db tetap berjalan (collab lebih dulu menyimpan isi yang tertunda)
$DC stop web collab api
# 2. Cabut semua sesi, tautan reset password, dan undangan yang belum dipakai: semua orang harus login lagi
$DC exec -T db psql -U pm -d pm -v ON_ERROR_STOP=1 -c "DELETE FROM sessions" -c "DELETE FROM password_resets" -c "DELETE FROM invites WHERE accepted_at IS NULL"
# 2b. Matikan semua tautan publik halaman (lewati bila database belum di 0028, atau sesudah `admin after-restore` yang sudah melakukannya)
# dan task (lewati bila belum di 0034): lihat juga "Tautan publik task"
$DC exec -T db psql -U pm -d pm -v ON_ERROR_STOP=1 -c "UPDATE work_items SET share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL, version = version + 1 WHERE share_token IS NOT NULL"
$DC exec -T db psql -U pm -d pm -v ON_ERROR_STOP=1 -c "UPDATE pages SET share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL, version = version + 1 WHERE share_token IS NOT NULL"
# 3. Password database: di Postgres dulu, baru di .env (bila Postgres menolak, .env tidak berubah)
chmod 600 .env
[ -z "$(tail -c1 .env)" ] || echo >> .env
P=$(openssl rand -hex 24)
printf "ALTER USER pm PASSWORD '%s';\n" "$P" | $DC exec -T db psql -U pm -d pm -v ON_ERROR_STOP=1 -q &&
  sed -i '/^POSTGRES_PASSWORD=/d' .env && echo "POSTGRES_PASSWORD=$P" >> .env && echo "password database diganti"
unset P
```

4. **Rahasia collab:** jalankan perintah di [Rahasia collab](#rahasia-collab).
5. **SMTP:** buat password baru di penyedia email, isi `SMTP_PASSWORD` di `.env`, lalu cabut yang lama di penyedia.
6. **Ganti password akun yang terdampak, admin lebih dulu**, selagi aplikasi masih mati, satu kali per akun. Bila dump bocor, itu berarti semua akun; minimal ganti semua admin sekarang, lalu minta yang lain memakai **Lupa password** segera setelah situs hidup.
   ```bash
   read -rs -p 'Password baru (min. 8 karakter): ' P; echo
   printf '%s' "$P" | $DC run --rm --no-deps -T api admin reset-password --email orang@perusahaan.co.id --password-stdin; unset P
   ```
7. **Nyalakan:** `$DC up -d`. Container `db` ikut dibuat ulang karena env-nya berubah; datanya tetap di volume. Cek dengan `$DC ps` dan `deploy/smoke.sh`.

Langkah 3 boleh diulang dari awal bila terputus di tengah: `psql` di dalam container `db` tidak memerlukan password. Bila api mencatat `password authentication failed`, isi `.env` dan Postgres tidak sama; hentikan api dan ulangi langkah 3. Tautan konfirmasi pemohon yang sudah terkirim tetap berlaku.

## Operator

Perintah darurat dijalankan di container api (`exec` saat api berjalan, `run --rm --no-deps` saat api dihentikan). Semuanya menulis langsung ke database, jadi tidak butuh login atau SMTP. `$DC` sesuai varian server, lihat [Perintah compose](#perintah-compose-dc).

**Reset password** (mis. admin lupa password dan SMTP belum jalan). Mengganti password dan mencabut semua sesi user itu; WebSocket yang masih terbuka putus pada pemeriksaan sesi berikutnya (≤ 5 menit). User yang dinonaktifkan harus diaktifkan dulu.

```bash
read -rs -p 'Password baru (min. 8 karakter): ' P; echo
printf '%s' "$P" | $DC exec -T api /api admin reset-password --email orang@perusahaan.co.id --password-stdin; unset P
```

Image sebelum 3b (juga setelah rollback) belum mengenal `--password-stdin`. Di sana pakai `--password "$P"`: tetap tidak masuk riwayat shell, tetapi sebentar terlihat di `ps`.

**Aktifkan lagi user yang dinonaktifkan.** Keanggotaan proyeknya tetap tersimpan selama nonaktif, jadi ia langsung melihat proyeknya lagi. Undangan lama yang ia kirim tetap kedaluwarsa.

```bash
$DC exec api /api admin reactivate --email orang@perusahaan.co.id
```

**Memulihkan proyek privat yang tidak bisa dibuka siapa pun.** Aplikasi mencegah keadaan ini (anggota terakhir yang aktif tidak bisa dikeluarkan atau dinonaktifkan), tetapi data lama atau restore bisa saja meninggalkannya. Proyek privat tidak punya jalan pintas admin: hanya anggota yang bisa membukanya. Cari dan tambahkan seorang admin sebagai anggota:

```bash
# Proyek privat tanpa anggota aktif
$DC exec db psql -U pm -d pm -c "SELECT p.key, p.name FROM projects p WHERE p.is_private AND NOT EXISTS (
  SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = p.id AND u.deactivated_at IS NULL);"
# Tambahkan admin sebagai anggota proyek KEY
$DC exec db psql -U pm -d pm -c "INSERT INTO project_members (project_id, user_id)
  SELECT p.id, u.id FROM projects p, users u WHERE p.key = 'KEY' AND u.email = 'admin@perusahaan.co.id' AND u.deactivated_at IS NULL
  ON CONFLICT DO NOTHING;"
```

> **Peringatan:** SQL ini melewati aturan akses aplikasi dan membuka isi proyek privat untuk orang itu. Pakai hanya untuk proyek yang benar-benar yatim, catat siapa yang melakukannya, dan beri tahu pemilik proyek. Setelah admin masuk, tambahkan anggota yang benar lewat Pengaturan proyek. Browser yang sedang terbuka baru melihat perubahan keanggotaan setelah dimuat ulang.

**Setelah restore database**: `admin after-restore`, lihat [Restore](#restore).

## Sebelum go-live

- [ ] Buat **minimal dua admin** (`admin create`, atau undang dengan peran Admin), dan pastikan keduanya bisa login.
- [ ] Kirim **undangan sungguhan** dan picu **email pemohon** (pindahkan task yang punya email pemohon ke Done) ke kotak surat **di luar** domain kantor (mis. Gmail). Pastikan keduanya sampai, tidak masuk spam, dan header-nya lolos **SPF dan DKIM** untuk domain `SMTP_FROM`. Bila gagal, lihat [Memeriksa email yang gagal terkirim](#memeriksa-email-yang-gagal-terkirim).
- [ ] DNS A record mengarah ke VPS, port **80 dan 443** terbuka, lalu jalankan di VPS **tanpa `-k`**: `deploy/smoke.sh https://<domain>` (sertifikat Let's Encrypt harus valid).
- [ ] Pasang **cron backup** (bagian Backup harian) dan **salinan off-site** (mesin lain / object storage), lalu lakukan **satu kali latihan restore** sampai selesai, termasuk `admin after-restore`, dan cek papan terbuka memuat ulang dengan benar.
- [ ] **Uji coba impor** satu papan Trello sungguhan ke proyek percobaan dulu, periksa hasilnya (kolom, anggota, komentar), baru impor ke proyek sebenarnya. Checklist, lampiran, dan tautan kartu tidak ikut diimpor; komentar lama di papan besar bisa tidak lengkap (Trello hanya mengekspor ±1000 aktivitas terbaru).

## Melihat log

```bash
$DC logs -f api
$DC logs -f --tail=100 caddy web db collab
$DC ps     # status + healthcheck
```

## Log: tidak ada access log, URI tidak pernah dicatat (disengaja)

URL berikut membawa token rahasia di path-nya, dan token tidak boleh sampai ke file log:

- `/r/{token}` dan `/api/r/{token}...` (halaman pemohon)
- `/invite/{token}` dan `/api/invites/{token}...`
- `/reset-password/{token}` dan `/api/auth/password-reset/{token}`

Dua lapis perlindungan di `deploy/Caddyfile`:

1. Tidak ada access log (tanpa direktif `log` di blok situs, Caddy tidak mencatat request biasa).
2. **Log error Caddy** (mis. `dial tcp ... api` saat api sedang restart dan pengguna menerima 502) secara bawaan memuat seluruh request termasuk URI. Karena itu blok global `log` memakai filter yang menghapus `request>uri`, `Cookie`, `Authorization` dan `Referer` dari setiap entri. Jangan hapus filter ini; bila menambah access log, filter yang sama harus tetap berlaku.

Token collab tidak pernah ada di URL: browser mengirimnya di pesan pertama WebSocket `/collab`, yang tidak dicatat siapa pun. Log collab tidak memuat token, isi halaman, atau query.

Log aplikasi (`logs api`) tidak mencatat path rute bertoken. Semua container memakai rotasi log `json-file` (10 MB x 3 file). Karena Caddy admin API dimatikan (`admin off`), perubahan Caddyfile diterapkan dengan `$DC restart caddy`.

## Pemeriksaan cepat

`deploy/smoke.sh [-k] [--no-collab] BASE_URL` memeriksa `/api/healthz`, header `Referrer-Policy: no-referrer` pada `/r/*`, HSTS, penolakan `Origin` asing, bahwa `/ws` sampai ke api (upgrade tanpa sesi dijawab 401), bahwa `/collab` sampai ke collab dan ditutup setelah 5 detik tanpa token, dan bahwa listener internal tidak terjangkau dari luar, serta bahwa `/mcp` menolak panggilan tanpa token dan `Origin` asing. Perintahnya sama untuk kedua varian compose. Pakai `--no-collab` bila collab sengaja dimatikan: `/collab` lalu harus mati. Pakai `-k` hanya untuk uji lokal dengan sertifikat internal Caddy.

## Uji lokal (tanpa domain)

**Tidak bisa di host yang menjalankan stack `pm-app`:** subnetnya dipatok dan sama, jadi `up` gagal dengan `Pool overlaps`. Pakai mesin lain, dan jangan menghentikan stack yang sedang dipakai orang.

Salin `.env.example` ke `.env.prodtest` (git-ignored), isi password dan ketiga rahasia collab yang nyata (bukan `ganti-...`), `DOMAIN=localhost`, `BASE_URL=https://localhost:18443`, `HTTP_PORT=18080`, `HTTPS_PORT=18443`, lalu:

```bash
docker compose -p pm-app-prodtest -f compose.prod.yml --env-file .env.prodtest up -d --build
deploy/smoke.sh -k https://localhost:18443
docker compose -p pm-app-prodtest -f compose.prod.yml --env-file .env.prodtest down -v
```
