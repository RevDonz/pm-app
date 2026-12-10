COMPOSE_DEV := docker compose -f compose.dev.yml
DEV_DATABASE_URL := postgres://pm:pm@localhost:55432/pm?sslmode=disable
SQLC_VERSION := v1.31.1

.PHONY: dev-up dev-down api test-api sqlc migrate rank-vectors

dev-up:
	$(COMPOSE_DEV) up -d --wait

dev-down:
	$(COMPOSE_DEV) down

api:
	cd api && DATABASE_URL='$(DEV_DATABASE_URL)' BASE_URL=http://localhost:8780 \
		SMTP_HOST=localhost SMTP_PORT=1785 SMTP_FROM=pm-app@localhost \
		go run ./cmd/api serve

test-api:
	cd api && TEST_DATABASE_URL='postgres://pm:pm@localhost:55432/postgres?sslmode=disable' go test ./...

sqlc:
	cd api && go run github.com/sqlc-dev/sqlc/cmd/sqlc@$(SQLC_VERSION) generate

migrate:
	cd api && DATABASE_URL='$(DEV_DATABASE_URL)' BASE_URL=http://localhost:8780 go run ./cmd/api migrate

rank-vectors:
	cd tools/rank-vectors && npm ci && node gen.mjs
