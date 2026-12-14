#!/usr/bin/env bash
# Board scale gate in a production build (T34, ruling F35): web/e2e/board.perf.spec.ts with E2E_PERF_PROD=1
# against `npm run build` (standalone server) and a throwaway database. On 720 open cards, ticking "Saya" and
# "Hapus filter" must show no long task over 100 ms and an interaction (press to next frame) under 100 ms.
#
#   make perf-board
#   make perf-board LAYOUT=spreadsheet|calendar|gantt|analytics
#
# With LAYOUT (--layout) the run is web/e2e/layouts.perf.spec.ts instead: the gates of that layout (or of the
# Analitik page) on the seeded fase3-board project.
#
# It uses ports 8781 (api) and 8782 (web) behind the dev Caddy on 8780, like `make e2e`: run it alone (on the
# shared dev host: inside the same lock as `make e2e`). It creates and drops the database pm_perf_board, builds
# web/.next and stops both servers when it ends, whatever happens.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DB=pm_perf_board
LAYOUT=""
if [ $# -gt 0 ]; then
  case "$1 ${2:-}" in
    "--layout spreadsheet" | "--layout calendar" | "--layout gantt" | "--layout analytics") LAYOUT=$2 ;;
    *)
      echo "usage: $0 [--layout spreadsheet|calendar|gantt|analytics]" >&2
      exit 2
      ;;
  esac
fi
COMPOSE=(docker compose -f "$ROOT/compose.dev.yml")
TMP=$(mktemp -d)
API_PID=""
WEB_PID=""

cleanup() {
  [ -n "$WEB_PID" ] && kill "$WEB_PID" 2>/dev/null || true
  [ -n "$API_PID" ] && kill "$API_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  "${COMPOSE[@]}" exec -T postgres psql -U pm -d postgres -qc "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null || true
  rm -rf "$TMP"
}
# EXIT runs cleanup once; INT/TERM end the script (and so run it) instead of resuming after the handler.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ss -ltn | grep -qE ':(8781|8782) '; then
  echo "ERROR: port 8781 or 8782 is in use (make api / make web / make e2e?). Stop it and retry." >&2
  exit 1
fi

(cd "$ROOT/web" && npm run build)
STANDALONE="$ROOT/web/.next/standalone"
rm -rf "$STANDALONE/.next/static" "$STANDALONE/public"
cp -r "$ROOT/web/.next/static" "$STANDALONE/.next/static"
[ -d "$ROOT/web/public" ] && cp -r "$ROOT/web/public" "$STANDALONE/public"
(cd "$ROOT/api" && go build -o "$TMP/api" ./cmd/api)

"${COMPOSE[@]}" exec -T postgres psql -U pm -d postgres -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS $DB WITH (FORCE)" -c "CREATE DATABASE $DB" >/dev/null
export DATABASE_URL="postgres://pm:pm@localhost:55432/$DB?sslmode=disable" BASE_URL=http://localhost:8780 \
  SMTP_HOST=localhost SMTP_PORT=1785 SMTP_FROM=pm-app@localhost HTTP_ADDR=127.0.0.1:8781
"$TMP/api" migrate >/dev/null
"$TMP/api" admin create --email admin@e2e.test --name "Admin E2E" --password rahasia123 >/dev/null
"$TMP/api" serve >"$TMP/api.log" 2>&1 &
API_PID=$!
(cd "$STANDALONE" && PORT=8782 HOSTNAME=127.0.0.1 exec node server.js) >"$TMP/web.log" 2>&1 &
WEB_PID=$!
for _ in $(seq 1 60); do
  curl -fsS http://localhost:8780/api/healthz >/dev/null 2>&1 && curl -fsS -o /dev/null http://localhost:8780/login 2>/dev/null && break
  sleep 1
done
curl -fsS http://localhost:8780/api/healthz >/dev/null || { echo "api not healthy via :8780"; cat "$TMP/api.log"; exit 1; }

cd "$ROOT/web"
if [ -n "$LAYOUT" ]; then
  E2E_PERF_PROD=1 E2E_PERF_LAYOUT="$LAYOUT" npx playwright test e2e/layouts.perf.spec.ts
else
  E2E_PERF_PROD=1 npx playwright test e2e/board.perf.spec.ts
fi
