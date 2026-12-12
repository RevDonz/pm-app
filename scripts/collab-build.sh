#!/usr/bin/env bash
# Builds collab/dist for `make collab` and `make e2e`. Installs the packages
# only when collab/package-lock.json changed since the last install, so a run
# that does not touch collab costs a compile and nothing more.
set -euo pipefail
cd "$(dirname "$0")/../collab"
installed=node_modules/.installed-lock.json # a copy; npm ci removes it with the rest
if ! cmp -s package-lock.json "$installed"; then
  npm ci --no-audit --no-fund
  cp package-lock.json "$installed"
fi
npm run --silent build
