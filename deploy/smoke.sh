#!/usr/bin/env bash
# Post-deploy smoke check.
#   deploy/smoke.sh [-k] BASE        e.g. deploy/smoke.sh https://pm.example.co.id
#   deploy/smoke.sh -k https://localhost:18443     (local test, self-signed CA)
# BASE may also come from the BASE_URL env var. -k skips TLS verification.
set -uo pipefail

CURL_OPTS=(-sS --max-time 15)
if [[ "${1:-}" == "-k" ]]; then CURL_OPTS+=(-k); shift; fi
BASE="${1:-${BASE_URL:-}}"
BASE="${BASE%/}"
if [[ -z "$BASE" ]]; then
  echo "usage: $0 [-k] BASE_URL" >&2
  exit 2
fi

fails=0
ok()   { echo "ok   - $1"; }
fail() { echo "FAIL - $1" >&2; fails=$((fails + 1)); }

# 1. api health, through Caddy.
body=$(curl "${CURL_OPTS[@]}" -f "$BASE/api/healthz" 2>&1) || body=""
if [[ "$body" == *'"ok":true'* ]]; then ok "GET /api/healthz -> $body"; else fail "GET /api/healthz (got: ${body:-no response})"; fi

# 2. requester page must not leak the token via Referer.
hdrs=$(curl "${CURL_OPTS[@]}" -D - -o /dev/null "$BASE/r/x" 2>&1 | tr -d "\r") || hdrs=""
if grep -qi '^referrer-policy: no-referrer$' <<<"$hdrs"; then ok "GET /r/x has Referrer-Policy: no-referrer"; else fail "GET /r/x lacks Referrer-Policy: no-referrer"; fi
if grep -qi '^cache-control:.*no-store' <<<"$hdrs"; then ok "GET /r/x has Cache-Control: no-store"; else fail "GET /r/x lacks Cache-Control: no-store"; fi

# 3. HSTS (only meaningful over https).
hdrs=$(curl "${CURL_OPTS[@]}" -D - -o /dev/null "$BASE/api/healthz" 2>&1 | tr -d "\r") || hdrs=""
if grep -qi '^strict-transport-security: max-age=31536000' <<<"$hdrs"; then ok "HSTS present"; else fail "HSTS header missing"; fi
if grep -qi '^x-content-type-options: nosniff' <<<"$hdrs"; then ok "X-Content-Type-Options: nosniff"; else fail "X-Content-Type-Options missing"; fi

# 4. Origin rule: a foreign Origin on a mutation must be rejected.
out=$(curl "${CURL_OPTS[@]}" -w '\n%{http_code}' -X POST -H 'Origin: https://evil.example' \
  -H 'Content-Type: application/json' -d '{"email":"a@b.c","password":"x"}' "$BASE/api/auth/login" 2>&1) || out=""
code="${out##*$'\n'}"
if [[ "$code" == "403" && "$out" == *bad_origin* ]]; then ok "foreign Origin -> 403 bad_origin"; else fail "foreign Origin not rejected (got: ${out//$'\n'/ })"; fi

# 5. The proxy routes the realtime socket to the api: an upgrade without a session is refused by the api itself.
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: $BASE" "$BASE/ws" 2>/dev/null) || true
code=${code:-000}
case "$code" in
  401) ok "GET /ws upgrade without session -> 401" ;;
  404 | 502) fail "GET /ws upgrade without session -> $code, expected 401 (the proxy does not route /ws to the api)" ;;
  403) fail "GET /ws upgrade without session -> 403, expected 401 (is BASE the api's BASE_URL? bad_origin)" ;;
  000) fail "GET /ws upgrade without session: no response, expected 401 (the proxy does not route /ws to the api)" ;;
  *) fail "GET /ws upgrade without session -> $code, expected 401" ;;
esac

# 6. Search and attachments are behind the session: no cookie -> 401 (also proves the proxy routes both to the api).
for path in "api/search?q=a" "api/attachments/00000000-0000-7000-8000-000000000000"; do
  code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$BASE/$path" 2>/dev/null) || true
  code=${code:-000}
  label="GET /${path%%\?*}"
  if [[ "$code" == "401" ]]; then ok "$label without session -> 401"; else fail "$label without session -> $code, expected 401"; fi
done

if ((fails > 0)); then echo "$fails check(s) failed" >&2; exit 1; fi
echo "all checks passed"
