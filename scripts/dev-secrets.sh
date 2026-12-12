#!/usr/bin/env bash
# Creates the three secrets the api and the collab server share in dev and E2E:
# random, different from each other, in a git-ignored file only its owner can
# read. Never the example values: the dev VM is shared (spec G85). Does nothing
# when the file is already there. Never prints a secret.
#
#   scripts/dev-secrets.sh [file]      default: .dev-secrets in the repo root
#
# The file is meant to be sourced by a shell (NAME=value lines). To rotate the
# secrets, delete it and restart `make api` and `make collab`.
set -euo pipefail
file=${1:-$(cd "$(dirname "$0")/.." && pwd)/.dev-secrets}
names=(COLLAB_TOKEN_SECRET COLLAB_TO_API_SECRET API_TO_COLLAB_SECRET)
umask 077

if [ ! -e "$file" ] && [ ! -L "$file" ]; then
  tmp=$(mktemp "$file.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  for name in "${names[@]}"; do
    value=$(openssl rand -hex 32)
    printf '%s=%s\n' "$name" "$value" >>"$tmp"
  done
  # A hard link appears complete or not at all, and never replaces a file: when
  # `make api` and `make collab` start together, both use the first one's.
  if ln "$tmp" "$file" 2>/dev/null; then
    echo "dev-secrets: created $file"
  fi
fi

fail() {
  echo "dev-secrets: $file $1. Delete it and run this again." >&2
  exit 1
}
[ -f "$file" ] && [ ! -L "$file" ] || fail "is not a regular file"
chmod 600 "$file"
for name in "${names[@]}"; do
  [ "$(grep -cE "^$name=[A-Za-z0-9_-]{32,}\$" "$file")" = 1 ] || fail "has no usable $name (one line, at least 32 characters)"
done
[ "$(sed -nE 's/^(COLLAB_TOKEN_SECRET|COLLAB_TO_API_SECRET|API_TO_COLLAB_SECRET)=//p' "$file" | sort -u | wc -l)" = 3 ] ||
  fail "has the same value twice"
