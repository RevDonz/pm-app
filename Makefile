COMPOSE_DEV := docker compose -f compose.dev.yml
DEV_DATABASE_URL := postgres://pm:pm@localhost:55432/pm?sslmode=disable
SQLC_VERSION := v1.31.1

.PHONY: perf-board bench-search bench-analytics bench-pages seed-search seed-fase3 dev-up dev-down api test-api sqlc migrate rank-vectors web test-web e2e-reset e2e e2e-webkit

dev-up:
	$(COMPOSE_DEV) up -d --wait

dev-down:
	$(COMPOSE_DEV) down

# Attachment blobs of the dev and E2E apis live in git-ignored folders of the
# repo (absolute paths: the api runs from api/). The api refuses to start when
# UPLOAD_DIR is set but missing, so the targets create it first.
DEV_UPLOAD_DIR := $(CURDIR)/.dev-uploads
E2E_UPLOAD_DIR := $(CURDIR)/.e2e-uploads

api:
	mkdir -p '$(DEV_UPLOAD_DIR)'
	cd api && DATABASE_URL='$(DEV_DATABASE_URL)' BASE_URL=http://localhost:8780 \
		SMTP_HOST=localhost SMTP_PORT=1785 SMTP_FROM=pm-app@localhost \
		UPLOAD_DIR='$(DEV_UPLOAD_DIR)' \
		go run ./cmd/api serve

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
perf-board:
	./scripts/perf-board.sh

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
E2E_API_ENV := DATABASE_URL='$(E2E_DATABASE_URL)' BASE_URL=http://localhost:8780 \
	SMTP_HOST=localhost SMTP_PORT=1785 SMTP_FROM=pm-app@localhost \
	UPLOAD_DIR='$(E2E_UPLOAD_DIR)'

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

e2e: e2e-reset
	@if ss -ltn | grep -q ':8781 '; then \
		echo "ERROR: port 8781 is already in use (is 'make api' running?). Stop it and retry." >&2; exit 1; fi
	@set -e; ROOT=$$PWD; \
	cd api && go build -o ../.e2e-api ./cmd/api && cd ..; \
	rm -f .e2e-api.pid .e2e-api.stop; \
	$(E2E_API_ENV) ./scripts/e2e-api.sh ./.e2e-api .e2e-api.pid .e2e-api.stop > .e2e-api.log 2>&1 & SUP_PID=$$!; \
	trap 'cd "$$ROOT"; touch .e2e-api.stop; kill $$SUP_PID 2>/dev/null || true; wait $$SUP_PID 2>/dev/null || true; rm -f .e2e-api .e2e-api.pid .e2e-api.stop' EXIT INT TERM; \
	for i in $$(seq 1 60); do \
		curl -fsS http://localhost:8780/api/healthz >/dev/null 2>&1 && break; \
		kill -0 $$SUP_PID 2>/dev/null || { echo "api supervisor exited early:"; cat .e2e-api.log; exit 1; }; \
		sleep 1; \
	done; \
	curl -fsS http://localhost:8780/api/healthz >/dev/null || { echo "api not healthy via :8780"; cat .e2e-api.log; exit 1; }; \
	cd web && npx playwright test $(PW_ARGS)
