# Deploy produksi pm-app (VPS kantor, Docker Compose + Caddy)

Stack: **Caddy** (TLS otomatis) -> **web** (Next.js) dan **api** (Go) -> **db** (PostgreSQL 17).
Hanya halaman pemohon `/r/*` yang dibuka untuk orang di luar tim; sisanya butuh login.

## Prasyarat

- Docker Engine + plugin Compose v2 (`docker compose version`).
- Domain publik dengan **A record** yang mengarah ke IP VPS (mis. `pm.example.co.id`). DNS harus sudah menyebar sebelum start, kalau tidak Let's Encrypt gagal menerbitkan sertifikat.
- Port **80 dan 443** (TCP; 443/UDP untuk HTTP/3) terbuka di firewall VPS dan tidak dipakai layanan lain. Port 80 dipakai Caddy untuk validasi sertifikat dan redirect ke https.

## Deploy pertama

```bash
git clone <url-repo> pm-app && cd pm-app
cp .env.example .env
nano .env          # isi DOMAIN, BASE_URL, POSTGRES_PASSWORD, SMTP_*
docker compose -f compose.prod.yml --env-file .env up -d --build
deploy/smoke.sh https://pm.example.co.id
```

Isi `.env` yang penting:

- `DOMAIN` dan `BASE_URL` harus cocok: `BASE_URL` adalah origin publik **persis** (`https://` + domain, plus `:port` bila bukan 443). API menolak (403 `bad_origin`) semua request non-GET dan sambungan `/ws` yang `Origin`-nya berbeda, jadi salah isi berarti login dan semua aksi gagal.
- `POSTGRES_PASSWORD`: buat dengan `openssl rand -hex 24` (hex supaya aman di URL koneksi). Jangan diganti setelah database terbentuk tanpa ikut mengganti password di dalam Postgres.
- `.env` berisi rahasia dan sudah di-`.gitignore`. Jangan di-commit.

API menjalankan migrasi database otomatis setiap start.

## Membuat admin pertama

```bash
docker compose -f compose.prod.yml --env-file .env exec api \
  /api admin create --email kamu@perusahaan.co.id --name "Nama Kamu" --password 'password-kuat-min-8'
```

Setelah itu login di `BASE_URL`, lalu undang anggota tim dari aplikasi.
(Password muncul di riwayat shell; ganti lewat aplikasi setelah login pertama.)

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
- **`SMTP_USERNAME` kosong berarti email dikirim tanpa autentikasi dan dalam plaintext.** API mencatat peringatan di log untuk host non-lokal. Jangan dipakai untuk server SMTP di internet.
- Setelah mengubah `.env`: `docker compose -f compose.prod.yml --env-file .env up -d api`.

## TRUSTED_PROXIES dan port api

API memakai header `X-Forwarded-For` untuk rate limit per IP (login 10/menit, endpoint pemohon 30/menit, dst.), tetapi **hanya dipercaya bila koneksi langsungnya datang dari CIDR di `TRUSTED_PROXIES`**. Di compose.prod.yml jaringan internal dipatok ke subnet `172.30.80.0/24` dan `TRUSTED_PROXIES` diisi subnet yang sama, sehingga hanya Caddy (satu jaringan dengan api) yang dipercaya.

Karena itu **port api tidak boleh dipublikasikan** ke host (jangan tambah `ports:` pada service `api`). Kalau port api terbuka, siapa pun bisa mengirim `X-Forwarded-For` palsu dan melewati rate limit. Bila subnet bentrok dengan jaringan lain di VPS, ubah subnet **dan** `TRUSTED_PROXIES` di `compose.prod.yml` bersamaan.

## Update (restart bergulir)

```bash
cd pm-app
git pull
docker compose -f compose.prod.yml --env-file .env up -d --build --no-deps api   # migrasi jalan otomatis
docker compose -f compose.prod.yml --env-file .env up -d --build --no-deps web
deploy/smoke.sh https://pm.example.co.id
```

Satu container per service, jadi tiap restart ada jeda beberapa detik (Caddy membalas 502). API menerima SIGTERM, menyelesaikan request, menutup WebSocket dengan kode 1001, lalu menghentikan worker; browser tersambung ulang otomatis dan memuat ulang data bila perlu. Job latar (auto-close, antrean email) aman bila dua instance api sempat berjalan bersamaan. Lakukan update di luar jam sibuk dan jalankan backup dulu.

## Backup harian

`deploy/backup.sh` membuat `backups/pm-YYYY-MM-DD.dump` (pg_dump format custom) dan `backups/uploads-YYYY-MM-DD.tgz` (volume uploads), lalu menghapus file yang lebih tua dari 14 hari. Keluar dengan status non-nol bila ada langkah yang gagal. Env opsional: `COMPOSE_PROJECT` (default `pm-app`), `COMPOSE_FILE`, `ENV_FILE`, `BACKUP_DIR`, `RETENTION_DAYS`.

Cron (`crontab -e` sebagai user yang boleh memakai docker), jam 02:30 setiap hari:

```
30 2 * * * /opt/pm-app/deploy/backup.sh >> /var/log/pm-app-backup.log 2>&1
```

Salin folder `backups/` ke tempat lain (mesin lain / object storage); backup di disk yang sama tidak menyelamatkan dari disk rusak.

## Restore

```bash
cd pm-app
docker compose -f compose.prod.yml --env-file .env stop api web
# Database: kosongkan lalu pulihkan
docker compose -f compose.prod.yml --env-file .env exec -T db dropdb -U pm pm
docker compose -f compose.prod.yml --env-file .env exec -T db createdb -U pm pm
docker compose -f compose.prod.yml --env-file .env exec -T db \
  pg_restore -U pm -d pm --no-owner < backups/pm-2026-12-10.dump
# Uploads
docker run --rm -v pm-app_uploads:/data -v "$PWD/backups:/backup" alpine:3 \
  sh -c 'rm -rf /data/* && tar xzf /backup/uploads-2026-12-10.tgz -C /data'
docker compose -f compose.prod.yml --env-file .env up -d
```

Nama volume `pm-app_uploads` mengikuti nama project compose (`pm-app`). Setelah restore dari backup yang lebih lama, klien yang terbuka akan otomatis memuat ulang papan (server membalas `resync_required`).

## Melihat log

```bash
docker compose -f compose.prod.yml --env-file .env logs -f api
docker compose -f compose.prod.yml --env-file .env logs -f --tail=100 caddy web db
docker compose -f compose.prod.yml --env-file .env ps     # status + healthcheck
```

## Tidak ada access log (disengaja)

Caddyfile **tidak memakai direktif `log`**, sehingga Caddy tidak menulis access log. URL berikut membawa token rahasia di path-nya, dan token tidak boleh sampai ke file log:

- `/r/{token}` dan `/api/r/{token}...` (halaman pemohon)
- `/invite/{token}` dan `/api/invites/{token}...`
- `/reset-password/{token}` dan `/api/auth/password-reset/{token}`

Kalau suatu saat butuh access log, tambahkan `log` hanya bersama filter yang membuang path di atas (mis. `filter { request>uri delete }`, atau hanya log path `/api/*` selain yang bertoken) dan uji dengan membuka `/r/x`. Log aplikasi (`logs api`) tidak mencatat token.

## Pemeriksaan cepat

`deploy/smoke.sh [-k] BASE_URL` memeriksa `/api/healthz`, header `Referrer-Policy: no-referrer` pada `/r/*`, HSTS, dan penolakan `Origin` asing. Pakai `-k` hanya untuk uji lokal dengan sertifikat internal Caddy.
