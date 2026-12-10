#!/usr/bin/env bash
# Runs the E2E api under a tiny supervisor: whenever the api exits it is started
# again (so a test can kill it and watch clients reconnect), until the stop file
# appears or this script gets SIGTERM/SIGINT.
#
#   scripts/e2e-api.sh <api-binary> <pid-file> <stop-file>
#
# The pid file always holds the PID of the api currently running (not of this
# supervisor). The environment is passed through to the api.
set -u
bin=${1:?api binary}
pidfile=${2:?pid file}
stopfile=${3:?stop file}

child=0
shutdown() {
  : >"$stopfile"
  if [ "$child" -gt 0 ]; then
    kill "$child" 2>/dev/null
    wait "$child" 2>/dev/null
  fi
  exit 0
}
trap shutdown TERM INT

# The caller removes a stale stop file before starting this script.
while [ ! -e "$stopfile" ]; do
  "$bin" serve &
  child=$!
  echo "$child" >"$pidfile"
  wait "$child"
  status=$?
  child=0
  [ -e "$stopfile" ] && break
  echo "e2e-api: api exited with status $status, restarting" >&2
  sleep 0.3
done
