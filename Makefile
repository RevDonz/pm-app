COMPOSE_DEV := docker compose -f compose.dev.yml
DEV_DATABASE_URL := postgres://pm:pm@localhost:55432/pm?sslmode=disable
SQLC_VERSION := v1.31.1

.PHONY: perf-board bench-search bench-analytics bench-pages seed-search seed-fase3 dev-up dev-down api test-api collab test-collab sqlc migrate rank-vectors web test-web e2e-reset e2e e2e-webkit e2e-collab-recheck secret-scan

dev-up:
	$(COMPOSE_DEV) up -d --wait

dev-down:
	$(COMPOSE_DEV) down

# Attachment blobs of the dev and E2E apis live in git-ignored folders of the
# repo (absolute paths: the api runs from api/). The api refuses to start when
# UPLOAD_DIR is set but missing, so the targets create it first.
DEV_UPLOAD_DIR := $(CURDIR)/.dev-uploads
E2E_UPLOAD_DIR := $(CURDIR)/.e2e-uploads

# The api and the collab server (collab/, Halaman) talk to each other on loopback only:
# collab's WebSocket on 8783 (Caddy routes /collab there), its internal listener on 8784,
# the api's internal listener on 8790. They share three secrets, generated once into the
# git-ignored .dev-secrets and read from it by the shell, so `make -n`, `ps` and the logs
# never show them.
COLLAB_API_ENV := INTERNAL_HTTP_ADDR=127.0.0.1:8790 COLLAB_INTERNAL_URL=http://127.0.0.1:8784
LOAD_DEV_SECRETS := set -a && . '$(CURDIR)/.dev-secrets' && set +a

# Dev and E2E servers listen on loopback only: the VM has a public address and the dev admin
# password is in git. The browser reaches them through Caddy on 127.0.0.1:8780.
api:
	mkdir -p '$(DEV_UPLOAD_DIR)'
	./scripts/dev-secrets.sh
	cd api && $(LOAD_DEV_SECRETS) && DATABASE_URL='$(DEV_DATABASE_URL)' BASE_URL=http://localhost:8780 \
		HTTP_ADDR=127.0.0.1:8781 \
		SMTP_HOST=localhost SMTP_PORT=1785 SMTP_FROM=pm-app@localhost \
		UPLOAD_DIR='$(DEV_UPLOAD_DIR)' $(COLLAB_API_ENV) \
		go run ./cmd/api serve

# Next to `make api` and `make web`. Without it pages can be read but not edited.
collab:
	./scripts/dev-secrets.sh
	./scripts/collab-build.sh
	cd collab && $(LOAD_DEV_SECRETS) && PORT=8783 INTERNAL_PORT=8784 INTERNAL_BIND=127.0.0.1 \
		API_INTERNAL_URL=http://127.0.0.1:8790 BASE_URL=http://localhost:8780 \
		node dist/index.js

# The copied lockfile tells scripts/collab-build.sh that the packages are current.
test-collab:
	cd collab && npm ci && cp package-lock.json node_modules/.installed-lock.json && npx vitest run

test-api:
	cd api && TEST_DATABASE_URL='postgres://pm:pm@localhost:55432/postgres?sslmode=disable' go test ./...

# Search latency benchmark (spec: p95 of /api/search under 100 ms on 10k items / 30k
# comments). Seeds a throwaway test database; never touches pm or pm_e2e.
bench-search:
	cd api && PM_SEARCH_BENCH=1 TEST_DATABASE_URL='postgres://pm:pm@localhost:55432/postgres?sslmode=disable' \
		go test ./internal/search/ -run '^TestSearchLatencyP95$$' -count=1 -timeout 30m -v

# Analytics latency benchmark (spec §5.5) on the fase3 seed: p95 of
# /api/analytics/overview within 800 ms, warm and cold, and warm p95 of
# /api/projects/{id}/analytics within 300 ms over the default 90 days and over 12 months
# with a filter, 400 ms over 12 months without one (controller ruling, 3a T7: target still
# 300, logged as met or missed). Its cold p95 is only reported. Seeds a throwaway test_* database; never touches pm
# or pm_e2e. PM_ANALYTICS_BENCH_CANDIDATE=1 also measures with the 0026 candidate index
# toggled (3a R3); PM_ANALYTICS_BENCH_OUT=<file> saves the report.
bench-analytics:
	cd api && PM_ANALYTICS_BENCH=1 TEST_DATABASE_URL='postgres://pm:pm@localhost:55432/postgres?sslmode=disable' \
		go test ./internal/analytics/ -run '^TestAnalyticsLatencyP95$$' -count=1 -timeout 30m -v

# Pages report (spec §8): the store's UPDATE on 128 KiB of text under 100 ms with its plan,
# at most 2 page.updated for 100 saves in a minute, page_revisions and WAL after 30 days of
# saves, /api/search p95 under 100 ms with 200 pages, and the snapshot's growth. Seeds
# throwaway test_* databases; never touches pm or pm_e2e. Takes about 8 minutes, up to 400 MB
# of tables, and writes about 9 GB of WAL (recycled, so pg_wal grows to max_wal_size at most).
bench-pages:
	cd api && PM_PAGES_BENCH=1 TEST_DATABASE_URL='postgres://pm:pm@localhost:55432/postgres?sslmode=disable' \
		go test ./internal/pages/ -run '^(TestStoreExplainUnder100ms|TestHundredSavesAtMostTwoEvents|TestSnapshotGrowthWithPages|TestThirtyDaySimulationReport)$$' -count=1 -timeout 30m -v

# Board scale gate on a production build (T34): see scripts/perf-board.sh. Uses ports 8781/8782 like make e2e.
# LAYOUT=spreadsheet|calendar|gantt|analytics runs that layout's gates instead (e2e/layouts.perf.spec.ts).
perf-board:
	./scripts/perf-board.sh $(if $(LAYOUT),--layout $(LAYOUT))

sqlc:
	cd api && go run github.com/sqlc-dev/sqlc/cmd/sqlc@$(SQLC_VERSION) generate

migrate:
	cd api && DATABASE_URL='$(DEV_DATABASE_URL)' BASE_URL=http://localhost:8780 go run ./cmd/api migrate

rank-vectors:
	cd tools/rank-vectors && npm ci && node gen.mjs

web:
	cd web && npm run dev

test-web:
	cd web && npm test && npx tsc --noEmit

E2E_DATABASE_URL := postgres://pm:pm@localhost:55432/pm_e2e?sslmode=disable
# WEBHOOK_TEST_LOOPBACK: webhooks may go to http:// on loopback, where web/e2e/webhookReceiver.ts listens.
# HTTP_ADDR: loopback only, like Caddyfile.dev: the E2E admin password is public, and with the line above
# an outside caller could otherwise make this api call local services.
E2E_API_ENV := DATABASE_URL='$(E2E_DATABASE_URL)' BASE_URL=http://localhost:8780 \
	HTTP_ADDR=127.0.0.1:8781 \
	SMTP_HOST=localhost SMTP_PORT=1785 SMTP_FROM=pm-app@localhost \
	UPLOAD_DIR='$(E2E_UPLOAD_DIR)' WEBHOOK_TEST_LOOPBACK=1

# Search-only seed (no intake mix, assignees, labels or confirmations).
seed-search:
	cd api && DATABASE_URL='$(E2E_DATABASE_URL)' go run ./cmd/seedsearch

# Fase 3 seed (Board F3B + Overview F3O1..F3O9): items, relations, history, cycles.
seed-fase3:
	cd api && DATABASE_URL='$(E2E_DATABASE_URL)' go run ./cmd/seedsearch -preset fase3 -project-key F3

e2e-reset:
	$(COMPOSE_DEV) exec -T postgres psql -U pm -d postgres -v ON_ERROR_STOP=1 \
		-c 'DROP DATABASE IF EXISTS pm_e2e WITH (FORCE)' -c 'CREATE DATABASE pm_e2e'
	rm -rf '$(E2E_UPLOAD_DIR)' # its blobs belonged to the dropped database
	mkdir -p '$(E2E_UPLOAD_DIR)'
	cd api && $(E2E_API_ENV) go run ./cmd/api migrate
	cd api && $(E2E_API_ENV) go run ./cmd/api admin create \
		--email admin@e2e.test --name "Admin E2E" --password rahasia123

# Chromium only. `make e2e-webkit` runs the WebKit project (the requester page's
# confirm and reject flows) instead. WebKit needs system libraries; on this dev host
# libavif16, libgav1-1 and libyuv0 were unpacked by hand (apt-get download + dpkg -x)
# into ~/.cache/ms-playwright/webkit-*/minibrowser-wpe/sys/lib, as there is no sudo.
e2e-webkit:
	$(MAKE) e2e E2E_WEBKIT=1 PW_ARGS=--project=webkit

# The "notifier lost" criterion (spec §8, plan P23): an api that pushes nothing to collab
# (COLLAB_NOTIFY=off, dev only), so only collab's 60 s re-check ends a connection. About 5 min.
e2e-collab-recheck:
	@COLLAB_NOTIFY=off PM_COLLAB_NOTIFY_OFF=1 $(MAKE) --no-print-directory e2e PW_ARGS=e2e/pages-recheck.spec.ts

# Starts with e2e-reset, then runs the api, collab and the web with Playwright, and stops
# them again: see scripts/e2e.sh. Refuses while another one runs on this account (any
# worktree: they share the ports and pm_e2e) and when port 8781-8784 or 8790 is in use.
e2e:
	@$(E2E_API_ENV) ./scripts/e2e.sh $(PW_ARGS)

# API tokens and webhook secrets must never be committed (scripts/secret-scan.sh).
secret-scan:
	./scripts/secret-scan.sh
