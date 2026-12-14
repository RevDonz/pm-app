#!/usr/bin/env bash
# Runs the E2E collab server under a tiny supervisor, like scripts/e2e-api.sh:
# whenever collab exits it is started again (so a test can kill it and watch
# clients reconnect), until the stop file appears or this script gets
# SIGTERM/SIGINT.
#
#   scripts/e2e-collab.sh <collab-entry.js> <pid-file> <stop-file>
#
# The pid file always holds the PID of the collab currently running (not of
# this supervisor). The environment is passed through to collab.
set -u
entry=${1:?collab entry (dist/index.js)}
pidfile=${2:?pid file}
stopfile=${3:?stop file}
# collab stores unsaved pages for at most 20 s on SIGTERM; then it is stuck.
stop_seconds=25

shutdown() {
  trap '' TERM INT
  : >"$stopfile"
  # `jobs`, not a variable: the signal may arrive just after collab was started.
  local child
  for child in $(jobs -pr); do
    kill -TERM "$child" 2>/dev/null
    for ((i = 0; i < stop_seconds * 10; i++)); do
      kill -0 "$child" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$child" 2>/dev/null; then
      echo "e2e-collab: collab did not stop within $stop_seconds s, killing it" >&2
      kill -KILL "$child" 2>/dev/null
    fi
    wait "$child" 2>/dev/null
  done
  exit 0
}
trap shutdown TERM INT

# The caller removes a stale stop file before starting this script.
while [ ! -e "$stopfile" ]; do
  node "$entry" &
  child=$!
  echo "$child" >"$pidfile"
  wait "$child"
  status=$?
  [ -e "$stopfile" ] && break
  echo "e2e-collab: collab exited with status $status, restarting" >&2
  sleep 0.3
done
