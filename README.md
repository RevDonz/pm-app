<div align="center">

<img src="web/src/app/icon.svg" alt="Logo Flow" width="96">

# Flow

**Project management realtime untuk tim developer, self-hosted.**

![Go](https://img.shields.io/badge/Go-1.25-00ADD8?logo=go&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)
![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

[Fitur](#fitur) · [Mulai cepat](#mulai-cepat-development) · [Self-hosting](#self-hosting-produksi) · [API dan MCP](#api-mcp-dan-webhook) · [Testing](#testing) · [Kontribusi](#kontribusi)

</div>

Flow adalah aplikasi web untuk mengelola task dan bug proyek aplikasi. Perubahan yang dibuat satu orang langsung muncul di layar semua orang tanpa refresh. Orang di luar tim yang meminta fitur atau melaporkan bug (pemohon) mendapat email berisi tautan untuk mengonfirmasi "sudah sesuai" atau berkomentar, tanpa perlu akun. Antarmukanya berbahasa Indonesia, waktu ditampilkan dalam WIB, dan seluruh stack dijalankan di server Anda sendiri dengan Docker Compose.

![Papan kanban Flow](docs/screenshots/board.png)

## Screenshot

| Tabel | Gantt |
|---|---|
| ![Tampilan tabel](docs/screenshots/table.png) | ![Tampilan Gantt](docs/screenshots/gantt.png) |
| **Detail task** | **Halaman kolaboratif** |
| ![Panel detail task](docs/screenshots/task-detail.png) | ![Halaman yang diedit bersama](docs/screenshots/pages.png) |

![Analitik proyek](docs/screenshots/analytics.png)

## Fitur

### Task dan tampilan

- Lima tampilan: **Papan** (kanban), **Daftar**, **Tabel** (spreadsheet), **Kalender**, dan **Gantt** (di ponsel hanya lihat).
- Status per proyek yang bisa diatur, prioritas, label, penerima tugas, estimasi poin, tanggal mulai dan tenggat.
- Sub-task, relasi antar-task (memblokir, duplikat, terkait), lampiran, komentar dengan mention, dan riwayat aktivitas.
- Filter, saved view, pencarian full-text, command palette (`Ctrl+K` / `Cmd+K`), dan pintasan keyboard (`?` untuk daftarnya).
- Arsip task, termasuk arsip otomatis yang bisa diatur.

### Perencanaan dan analitik

- **Siklus** dengan burndown, serta **Modul**.
- **Intake** untuk permintaan masuk: terima, tolak, tandai duplikat, atau tunda.
- **Analitik** per proyek dan lintas proyek.

### Kolaborasi realtime

- Papan, detail task, komentar, dan notifikasi diperbarui lewat WebSocket, dengan penanda siapa yang sedang online.
- **Halaman** yang diedit bersama (Tiptap + Yjs), per proyek maupun umum, dengan riwayat versi, sampah, mention, ekspor Markdown/teks, dan cetak.
- Inbox notifikasi dan preferensi email per jenis notifikasi.

### Pemohon dan berbagi

- Sampai 10 pemohon per task. Task menjadi Done setelah semua mengonfirmasi, satu penolakan mengembalikannya, dan putaran tanpa penolakan ditutup otomatis setelah 7 hari.
- Daftar stakeholder untuk mengisi data pemohon, bisa diimpor dari spreadsheet atau CSV.
- Tautan publik hanya-baca untuk task dan Halaman.

### Administrasi dan integrasi

- Undangan anggota, peran admin dan anggota, proyek publik atau privat.
- Log audit untuk admin ([docs/audit-log.md](docs/audit-log.md)).
- Impor dari Trello, Jira, dan Linear.
- Token API pribadi, webhook, dan server MCP.
- Tema terang, gelap, atau mengikuti sistem.

## Teknologi

| Bagian | Teknologi |
|---|---|
| API (`api/`) | Go 1.25, chi, pgx, sqlc, golang-migrate, WebSocket (`coder/websocket`), MCP Go SDK |
| Web (`web/`) | Next.js 16, React 19, TypeScript, Tailwind CSS 4, TanStack Query, Radix UI, dnd-kit, Tiptap |
| Collab (`collab/`) | Node.js, Hocuspocus, Yjs |
| Database | PostgreSQL 17 |
| Deploy | Docker Compose, Caddy |
| Test | `go test`, Vitest, Playwright, axe-core |

## Arsitektur

```mermaid
flowchart LR
    B["Browser"] -->|HTTPS| C["Caddy"]
    T["Alat AI / skrip"] -->|"token API"| C
    C -->|"halaman"| W["web (Next.js)"]
    C -->|"/api, /ws, /mcp"| A["api (Go)"]
    C -->|"/collab"| H["collab (Hocuspocus)"]
    H <-->|"listener internal"| A
    A --> D[("PostgreSQL")]
    A -->|SMTP| M["Email"]
    A -->|HTTP| X["Penerima webhook"]
```

`collab` tidak mengakses database. Ia memuat dan menyimpan Halaman lewat listener internal `api`, yang tidak dirutekan oleh Caddy.

## Mulai cepat (development)

### Prasyarat

- Docker dengan plugin Compose
- Go 1.25.11 atau lebih baru
- Node.js 22.22.2+ atau 24.15.0+ (diperlukan oleh dependency test web)
- `make` dan `openssl`

Konfigurasi dev ditujukan untuk Linux: Caddy berjalan dengan `network_mode: host`. Di Docker Desktop, aktifkan "Enable host networking".

### Langkah

1. Ambil kode dan pasang dependency web.

   ```bash
   git clone https://github.com/RevDonz/pm-app.git && cd pm-app
   (cd web && npm ci)
   ```

2. Nyalakan PostgreSQL, Mailpit, dan Caddy, lalu jalankan migrasi.

   ```bash
   make dev-up
   make migrate
   ```

3. Buat admin pertama. Ganti email, nama, dan password sesuai kebutuhan (minimal 8 karakter).

   ```bash
   (cd api && printf '%s' 'ganti-password-dev' | \
     DATABASE_URL='postgres://pm:pm@localhost:55432/pm?sslmode=disable' \
     BASE_URL=http://localhost:8780 \
     go run ./cmd/api admin create --email admin@example.com --name "Admin" --password-stdin)
   ```

4. Jalankan tiga server, masing-masing di terminal terpisah.

   ```bash
   make api      # API Go di 127.0.0.1:8781
   make web      # Next.js di 127.0.0.1:8782
   make collab   # edit bersama Halaman di 127.0.0.1:8783
   ```

5. Buka <http://localhost:8780>. Email yang dikirim aplikasi bisa dibaca di Mailpit, <http://localhost:8785>.

Tanpa `make collab`, Halaman bisa dibaca tetapi tidak bisa diedit. `make api` dan `make collab` membuat tiga rahasia acak di `.dev-secrets` (diabaikan git). Matikan container dengan `make dev-down`.

> Semua server dev hanya mendengarkan di loopback. Password database dev ada di repo, jadi jangan membukanya ke jaringan. Untuk mengakses dari mesin lain, pakai SSH tunnel ke port 8780.

## Self-hosting (produksi)

Stack produksi ada di `compose.prod.yml`: Caddy (TLS otomatis), web, api, collab, dan PostgreSQL. Anda memerlukan Docker Engine 28.0+, Compose v2.24.4+, domain yang mengarah ke server, serta port 80 dan 443.

```bash
cp .env.example .env
# Isi DOMAIN, BASE_URL, POSTGRES_PASSWORD, SMTP_*, dan tiga rahasia collab
# (COLLAB_TOKEN_SECRET, COLLAB_TO_API_SECRET, API_TO_COLLAB_SECRET; nilainya harus berbeda)
docker compose -f compose.prod.yml --env-file .env up -d --build
deploy/smoke.sh https://pm.example.com
```

Setelah itu buat admin pertama. **Baca [deploy/README.md](deploy/README.md) sebelum memasang**: di sana ada pembuatan admin, SMTP, varian di belakang reverse proxy (`compose.behind-proxy.yml`), update dan rollback, backup (`deploy/backup.sh`), restore, serta checklist sebelum go-live.

`APP_NAME` mengganti nama aplikasi yang tampil (default `Flow`). Semua variabel didokumentasikan di [.env.example](.env.example).

## API, MCP, dan webhook

**REST API.** Buat token di **Pengaturan > Token API**, lalu kirim sebagai `Authorization: Bearer <token>`. Dokumentasi interaktif ada di `/docs/api` di aplikasi, dan spesifikasi OpenAPI ada di `/api/openapi.json` (sumbernya [api/internal/openapi/openapi.yaml](api/internal/openapi/openapi.yaml)). Token bekerja sebagai pemiliknya dengan peran anggota, dan hanya pada endpoint yang ada di dokumen OpenAPI.

**MCP.** Endpoint `/mcp` memakai token API yang sama. Contoh menghubungkan Claude Code:

```bash
claude mcp add --transport http flow https://pm.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

| Akses | Tool |
|---|---|
| Baca | `list_projects`, `get_project`, `list_tasks`, `search_tasks`, `get_task`, `list_pages`, `search_pages`, `get_page` |
| Tulis | `create_task`, `update_task`, `add_comment`, `create_page` |

**Webhook.** Diatur admin di pengaturan proyek. Setiap pengiriman ditandatangani (`X-PM-Signature`, HMAC-SHA256) dan bisa terkirim lebih dari sekali, jadi verifikasi tanda tangan lalu deduplikasi berdasarkan `id`. Tujuan default harus HTTPS ke alamat publik pada port 443 atau 8443; pengecualian diatur lewat `WEBHOOK_ALLOW_HOSTS`. Contoh kode penerima ada di `/docs/api#webhook`.

## Testing

Test API memerlukan database dev (`make dev-up`).

```bash
make test-api                              # go test ./...
make test-web                              # Vitest + type check
make test-collab                           # Vitest
(cd web && npx playwright install --with-deps chromium)  # sekali saja, butuh sudo
make e2e                                   # Playwright E2E
make secret-scan                           # cari token atau rahasia webhook di file repo
```

`make e2e` mereset database `pm_e2e`, menyalakan api dan collab, menjalankan Playwright, lalu menghentikannya. Port 8781-8784 dan 8790 harus kosong, jadi hentikan dulu `make api`, `make web`, dan `make collab` (container dari `make dev-up` tetap menyala).

Target lain: `make e2e-webkit`, `make perf-board`, `make bench-search`, `make bench-analytics`, dan `make bench-pages` (lihat komentar di [Makefile](Makefile)). Repository ini belum punya pipeline CI, jadi jalankan test secara lokal.

## Struktur proyek

```
api/              API Go
  cmd/api/        entry point: serve, migrate, dan perintah admin
  internal/       package per domain; SQL dan migrasi di internal/db
web/              aplikasi Next.js
  src/            halaman, komponen, dan library
  e2e/            test Playwright
collab/           server edit bersama Halaman (lihat collab/README.md)
deploy/           Caddyfile, backup, smoke test, panduan produksi
docs/             log audit, screenshot, spesifikasi dan rencana
scripts/          skrip dev, E2E, dan pemeriksaan rahasia
tools/            alat bantu pengembangan
compose.*.yml     stack dev, produksi, dan di belakang reverse proxy
```

## Keamanan

- Password di-hash dengan argon2id. Cookie sesi `HttpOnly` dan `SameSite=Lax`, serta `Secure` di produksi.
- Request dari sesi browser yang mengubah data, dan koneksi WebSocket, ditolak bila `Origin` berbeda dari `BASE_URL`. Endpoint sensitif dibatasi lajunya.
- Web memakai Content Security Policy berbasis nonce.
- Halaman bertoken (pemohon, undangan, reset password, tautan publik) membawa rahasia di URL. Caddy tidak menulis access log dan menghapus URI dari log error. Pertahankan ini bila Anda mengganti reverse proxy.
- Di produksi, port api tidak dipublikasikan dan database hanya terjangkau dari api.
- Database menyimpan data sensitif, termasuk rahasia webhook dan token tautan publik. Perlakukan dump dan backup sebagai rahasia.

Menemukan celah keamanan? Jangan tulis detailnya di issue publik. Hubungi pemilik repository secara privat.

## Kontribusi

1. Buat branch dari `main`.
2. Sertakan test untuk perubahan perilaku, lalu jalankan test yang relevan dan `make secret-scan`.
3. Setelah mengubah query SQL, jalankan `make sqlc`. Setelah mengubah `openapi.yaml`, jalankan `go generate ./internal/openapi` di `api/`.
4. Perbarui dokumentasi bila perilaku, konfigurasi, atau langkah deploy berubah.
5. Buka pull request yang menjelaskan apa yang berubah dan alasannya.

Sebelum mengubah web, baca [web/AGENTS.md](web/AGENTS.md): versi Next.js yang dipakai berbeda dari versi lama di beberapa API dan konvensi. Spesifikasi desain tiap fase ada di [docs/superpowers/specs](docs/superpowers/specs).

## Lisensi

Belum ada lisensi yang dipilih untuk repository ini.
