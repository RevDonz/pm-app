#!/usr/bin/env bash
# `make e2e`: resets the E2E database, starts the api and the collab server
# under their supervisors, runs Playwright (which starts the web), and stops
# everything it started, whatever happens: success, failure, Ctrl-C or SIGTERM.
#
#   scripts/e2e.sh [playwright arguments]
#
# The Makefile passes the api's environment (E2E_API_ENV). What joins the api and
# collab is added here, for the two servers only; their secrets come from
# .dev-secrets and reach neither Playwright, nor a command line, nor a log.
set -euo pipefail
# The admin's session cookie (web/e2e/.auth), traces and logs: for this account only.
umask 077
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

API_PORT=8781
WEB_PORT=8782
COLLAB_PORT=8783
COLLAB_INTERNAL_PORT=8784
API_INTERNAL_PORT=8790
COLLAB_HEALTHZ="http://127.0.0.1:$COLLAB_INTERNAL_PORT/healthz"
API_HEALTHZ=http://localhost:8780/api/healthz # through Caddy, like the browser

# One run at a time on this account, whatever the worktree: the ports and the
# database pm_e2e are shared. A port check alone cannot see a run that is still
# resetting or building. (Not the lock some callers hold around `make`.)
LOCK=$HOME/.cache/pm-app-e2e.lock
take_lock() {
  mkdir -p "$(dirname "$LOCK")"
  exec 9>>"$LOCK"
  if ! flock -n 9; then
    echo "ERROR: another 'make e2e' is running: $(cat "$LOCK"). Wait for it or stop it, then retry." >&2
    exit 1
  fi
  echo "pid $$ in $ROOT since $(date '+%F %T')" >"$LOCK"
}

check_ports() {
  local p busy=0
  for p in "$API_PORT" "$WEB_PORT" "$COLLAB_PORT" "$COLLAB_INTERNAL_PORT" "$API_INTERNAL_PORT"; do
    if ss -Hltn "sport = :$p" | grep -q .; then
      echo "ERROR: port $p is already in use (is 'make api', 'make web' or 'make collab' running?). Stop it and retry." >&2
      busy=1
    fi
  done
  return "$busy"
}

API_SUP=""
COLLAB_SUP=""
PLAYWRIGHT=""

# stop <pid> <signal> <seconds>: signals a child of this script and waits; when
# it takes longer, kills it and its own children.
stop() {
  local pid=$1 i
  kill "-$2" "$pid" 2>/dev/null || true
  for ((i = 0; i < $3 * 10; i++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "e2e: process $pid did not stop within $3 s, killing it" >&2
    pkill -KILL -P "$pid" || true
    kill -KILL "$pid" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}

cleanup() {
  trap '' INT TERM # a second Ctrl-C does not leave servers behind
  cd "$ROOT"
  # First of all: what Ctrl-C has stopped already is not started again.
  touch .e2e-api.stop .e2e-collab.stop || true # e.g. a full disk: still stop the servers
  # SIGINT is the signal on which Playwright also stops the web it started.
  [ -z "$PLAYWRIGHT" ] || stop "$PLAYWRIGHT" INT 30
  # Collab before the api: it stores unsaved pages through it.
  [ -z "$COLLAB_SUP" ] || stop "$COLLAB_SUP" TERM 30
  [ -z "$API_SUP" ] || stop "$API_SUP" TERM 30
  # A signal between starting a server and noting its pid.
  local pid
  for pid in $(jobs -pr); do stop "$pid" TERM 30; done
  rm -f .e2e-api .e2e-api.pid .e2e-api.stop .e2e-api.hold .e2e-collab.pid .e2e-collab.stop
}

# wait_healthy <name> <url> <supervisor pid> <log>
wait_healthy() {
  local i
  for ((i = 0; i < 60; i++)); do
    if curl -fsS -m 5 "$2" >/dev/null 2>&1; then return 0; fi
    kill -0 "$3" 2>/dev/null || break
    sleep 0.5
  done
  echo "ERROR: $1 is not healthy ($2). Its log:" >&2
  cat "$4" >&2
  return 1
}

# Before the trap: a run that is refused here has created nothing and cleans up nothing.
take_lock
check_ports
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
make --no-print-directory e2e-reset
./scripts/dev-secrets.sh
(cd api && go build -o ../.e2e-api ./cmd/api)
./scripts/collab-build.sh
check_ports # again: a build takes a while
# The logs and the cookie too: written anew, they get the umask's mode.
rm -f .e2e-api.pid .e2e-api.stop .e2e-api.hold .e2e-collab.pid .e2e-collab.stop .e2e-api.log .e2e-collab.log web/e2e/.auth/admin.json

# 9>&-: a server that outlives this script does not keep the lock.
(
  set -a
  . ./.dev-secrets
  INTERNAL_HTTP_ADDR=127.0.0.1:$API_INTERNAL_PORT
  COLLAB_INTERNAL_URL=http://127.0.0.1:$COLLAB_INTERNAL_PORT
  exec ./scripts/e2e-api.sh ./.e2e-api .e2e-api.pid .e2e-api.stop
) >.e2e-api.log 2>&1 9>&- &
API_SUP=$!
(
  set -a
  . ./.dev-secrets
  PORT=$COLLAB_PORT INTERNAL_PORT=$COLLAB_INTERNAL_PORT INTERNAL_BIND=127.0.0.1
  API_INTERNAL_URL=http://127.0.0.1:$API_INTERNAL_PORT
  exec ./scripts/e2e-collab.sh collab/dist/index.js .e2e-collab.pid .e2e-collab.stop
) >.e2e-collab.log 2>&1 9>&- &
COLLAB_SUP=$!
wait_healthy api "$API_HEALTHZ" "$API_SUP" .e2e-api.log
wait_healthy collab "$COLLAB_HEALTHZ" "$COLLAB_SUP" .e2e-collab.log

# In a session of its own, so that a signal to the whole process group (Ctrl-C,
# `timeout`) reaches it only through cleanup: SIGTERM would kill Playwright and
# leave the web server it started behind.
cd web
setsid node_modules/.bin/playwright test "$@" 9>&- &
PLAYWRIGHT=$!
cd ..
status=0
wait "$PLAYWRIGHT" || status=$?
PLAYWRIGHT=""
exit "$status"
