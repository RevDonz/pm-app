#!/usr/bin/env bash
# Daily backup: pg_dump (custom format) + uploads volume tarball, 14-day retention.
# One backup a day per folder: it never overwrites an existing one (exit 1). For another one on the
# same day give it a folder of its own: BACKUP_DIR="backups/manual/$(date +%F-%H%M)".
# Run from anywhere; it works relative to the repo root.
# Overridable env:
#   COMPOSE_PROJECT  compose project name           (default: pm-app)
#   COMPOSE_FILE     compose file                   (default: <repo>/compose.prod.yml)
#   ENV_FILE         env file passed to compose     (default: <repo>/.env if it exists)
#   BACKUP_DIR       output dir                     (default: <repo>/backups)
#   RETENTION_DAYS   delete files older than this   (default: 14)
set -euo pipefail
# The dump holds password hashes and invite/reset/requester tokens: owner-only.
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="${COMPOSE_PROJECT:-pm-app}"
FILE="${COMPOSE_FILE:-$ROOT/compose.prod.yml}"
ENVF="${ENV_FILE:-}"
if [[ -z "$ENVF" && -f "$ROOT/.env" ]]; then ENVF="$ROOT/.env"; fi
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
# Kept absolute so the backup path is unambiguous regardless of the cwd (cron runs elsewhere).
case "$BACKUP_DIR" in
  /*) ;;
  *) BACKUP_DIR="$(realpath -m "$BACKUP_DIR")" ;;
esac
RETENTION_DAYS="${RETENTION_DAYS:-14}"
DATE="$(date +%F)"

compose=(docker compose -p "$PROJECT" -f "$FILE")
if [[ -n "$ENVF" ]]; then compose+=(--env-file "$ENVF"); fi

mkdir -p -m 700 "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
DUMP="$BACKUP_DIR/pm-$DATE.dump"
UPLOADS="$BACKUP_DIR/uploads-$DATE.tgz"

for f in "$DUMP" "$UPLOADS"; do
  if [[ -e "$f" ]]; then
    echo "backup: $f already exists and is not overwritten. Use another BACKUP_DIR, or move that file away." >&2
    exit 1
  fi
done

trap 'rm -f "$DUMP.part" "$UPLOADS.part"' EXIT

# Write both to .part first: a failed run leaves neither a truncated "good" file nor half a pair that
# would block the next try.
"${compose[@]}" exec -T db pg_dump -Fc -U pm pm > "$DUMP.part"
[[ -s "$DUMP.part" ]] || { echo "backup: pg_dump produced an empty file" >&2; rm -f "$DUMP.part"; exit 1; }
chmod 600 "$DUMP.part"

# Run as the api's uid (65532, see api/Dockerfile) so blobs may stay 0600/0700, and stream the
# tarball to stdout: the host user (not 65532) writes the .part file inside the 700 backup dir.
docker run --rm --network none --user 65532:65532 -v "${PROJECT}_uploads:/data:ro" alpine:3 \
  tar czf - --exclude=./tmp -C /data . > "$UPLOADS.part"
chmod 600 "$UPLOADS.part"
mv "$DUMP.part" "$DUMP"
mv "$UPLOADS.part" "$UPLOADS"

find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'pm-*.dump' -o -name 'uploads-*.tgz' \) \
  -mtime +"$RETENTION_DAYS" -print -delete

echo "backup ok: $DUMP ($(du -h "$DUMP" | cut -f1)), $UPLOADS ($(du -h "$UPLOADS" | cut -f1))"
