#!/usr/bin/env bash
# Looks for an API token or a webhook secret in the tracked files. There is no
# CI here: run `make secret-scan` before a commit that touched tests or docs.
# A file under testdata/ whose text says "# fake secrets for tests" is skipped.
# Exit 1 with file:line for each hit; the secret itself is never printed.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 2

pattern='pm_[A-Za-z0-9_-]{43}[A-Za-z0-9]{6}|whsec_[A-Za-z0-9_-]{43}'
hits=$(git grep --untracked -nIE -e "$pattern" -- .)
status=$?
if ((status > 1)); then echo "secret-scan: git grep failed" >&2; exit 2; fi

found=0
while IFS=: read -r file line _; do
  [[ -z "$file" ]] && continue
  if [[ "$file" == */testdata/* ]] && grep -q '# fake secrets for tests' -- "$file"; then continue; fi
  echo "secret-scan: $file:$line looks like a secret" >&2
  found=1
done <<<"$hits"
((found)) || echo "secret-scan: clean"
exit "$found"
