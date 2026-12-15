#!/usr/bin/env bash
# Post-deploy smoke check.
#   deploy/smoke.sh [-k] [--no-collab] BASE      e.g. deploy/smoke.sh https://pm.example.co.id
#   deploy/smoke.sh -k https://localhost:18443     (local test, self-signed CA)
# BASE may also come from the BASE_URL env var. -k skips TLS verification.
# --no-collab: collab is stopped on purpose (pages are read-only); /collab must then be dead.
set -uo pipefail

CURL_OPTS=(-sS --max-time 15)
COLLAB=1
while [[ "${1:-}" == -* ]]; do
  case "$1" in
    -k) CURL_OPTS+=(-k) ;;
    --no-collab) COLLAB=0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
BASE="${1:-${BASE_URL:-}}"
BASE="${BASE%/}"
if [[ -z "$BASE" ]]; then
  echo "usage: $0 [-k] [--no-collab] BASE_URL" >&2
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

# 7. Page editing: the proxy routes /collab to the collab server, which opens the WebSocket and closes it by
#    itself after 5 s without a token. --http1.1: over HTTP/2 curl would send a plain GET, not an upgrade.
rc=0
code=$(curl "${CURL_OPTS[@]}" --http1.1 -o /dev/null -w '%{http_code}' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: $BASE" "$BASE/collab" 2>/dev/null) || rc=$?
code=${code:-000}
label="/collab upgrade without token"
if ((COLLAB)); then
  case "$code" in
    101) if ((rc == 28)); then fail "$label stays open, expected collab to close it after 5 s"; else ok "$label is closed (not 502)"; fi ;;
    403) fail "$label -> 403, expected 101 (is BASE the BASE_URL of collab?)" ;;
    502 | 503) fail "$label -> $code: collab is not running (docker compose ps collab); if that is on purpose, use --no-collab" ;;
    *) fail "$label -> $code, expected 101 (the proxy does not route /collab to collab, or drops the upgrade)" ;;
  esac
else
  case "$code" in
    502 | 503 | 404) ok "/collab is off, as --no-collab says (-> $code)" ;;
    *) fail "$label -> $code although --no-collab was given: collab is running" ;;
  esac
fi

# 8. The internal listeners (api and collab, answers 401 without a secret) are not reachable from outside.
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$BASE/api/internal/collab/load" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "404" ]]; then ok "GET /api/internal/collab/load -> 404"; else fail "GET /api/internal/collab/load -> $code, expected 404"; fi
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$BASE/internal/collab/load" 2>/dev/null) || true
code=${code:-000}
case "$code" in
  2?? | 401 | 5?? | 000) fail "GET /internal/collab/load -> $code, expected a page that does not exist (is an internal listener routed?)" ;;
  *) ok "GET /internal/collab/load is not routed (-> $code)" ;;
esac

# 9. Public page and task links (/s/{token}): reachable without a session, kept out of caches, Referer and search
#    engines; a link that does not exist is 404 share_not_found. Switching one on or off needs a session.
token=$(printf 'A%.0s' {1..43})
for path in "s/$token" "api/share/$token"; do
  label="GET /${path%/*}/<no such link>"
  out=$(curl "${CURL_OPTS[@]}" -D - -w '\n%{http_code}' "$BASE/$path" 2>/dev/null | tr -d "\r") || out=""
  code="${out##*$'\n'}"
  if [[ "$path" == api/* ]]; then
    if [[ "$code" == "404" && "$out" == *share_not_found* ]]; then ok "$label -> 404 share_not_found"; else fail "$label -> ${code:-000}, expected 404 share_not_found"; fi
  else
    if [[ "$code" == "200" ]]; then ok "$label without session -> 200"; else fail "$label without session -> ${code:-000}, expected 200"; fi
  fi
  for h in '^referrer-policy: no-referrer$' '^cache-control:.*no-store' '^x-robots-tag:.*noindex'; do
    if grep -qi "$h" <<<"$out"; then ok "$label has ${h#^}"; else fail "$label lacks ${h#^}"; fi
  done
done
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$BASE/api/pages/00000000-0000-7000-8000-000000000000/share" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "401" ]]; then ok "GET /api/pages/<id>/share without session -> 401"; else fail "GET /api/pages/<id>/share without session -> $code, expected 401"; fi
# A shared task uses the same /s and /api/share addresses; its files have their own routes, with the same
# 404 and headers for a link that does not exist. Switching one on or off needs a session.
for path in "files/00000000-0000-7000-8000-000000000000" "files/00000000-0000-7000-8000-000000000000/thumb"; do
  label="GET /api/share/<no such link>/${path%%/*}/<id>${path##*-000000000000}"
  out=$(curl "${CURL_OPTS[@]}" -D - -w '\n%{http_code}' "$BASE/api/share/$token/$path" 2>/dev/null | tr -d "\r") || out=""
  code="${out##*$'\n'}"
  if [[ "$code" == "404" && "$out" == *share_not_found* ]]; then ok "$label -> 404 share_not_found"; else fail "$label -> ${code:-000}, expected 404 share_not_found"; fi
  for h in '^referrer-policy: no-referrer$' '^cache-control:.*no-store' '^x-robots-tag:.*noindex'; do
    if grep -qi "$h" <<<"$out"; then ok "$label has ${h#^}"; else fail "$label lacks ${h#^}"; fi
  done
done
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$BASE/api/items/00000000-0000-7000-8000-000000000000/share" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "401" ]]; then ok "GET /api/items/<id>/share without session -> 401"; else fail "GET /api/items/<id>/share without session -> $code, expected 401"; fi

# 10. API tokens (Fase 3c): the OpenAPI document needs a session or a token, a bad token is refused with its own
#     code, and another Authorization scheme (a proxy's Basic auth) does not turn a request into a token request.
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' "$BASE/api/openapi.json" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "401" ]]; then ok "GET /api/openapi.json without session -> 401"; else fail "GET /api/openapi.json without session -> $code, expected 401"; fi
out=$(curl "${CURL_OPTS[@]}" -w '\n%{http_code}' -H 'Authorization: Bearer pm_invalid' "$BASE/api/projects" 2>/dev/null) || out=""
code="${out##*$'\n'}"
if [[ "$code" == "401" && "$out" == *invalid_token* ]]; then ok "GET /api/projects with a bad token -> 401 invalid_token"; else fail "GET /api/projects with a bad token -> ${out//$'\n'/ }, expected 401 invalid_token"; fi
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' -H 'Authorization: Basic dXNlcjpwYXNz' "$BASE/api/healthz" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "200" ]]; then ok "GET /api/healthz with Basic auth -> 200"; else fail "GET /api/healthz with Basic auth -> $code, expected 200"; fi

# 11. MCP (/mcp): routed to the api, refuses a call without a token, and refuses a foreign Origin.
ping='{"jsonrpc":"2.0","id":1,"method":"ping"}'
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "$ping" "$BASE/mcp" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "401" ]]; then ok "POST /mcp without token -> 401"; else fail "POST /mcp without token -> $code, expected 401 (does the proxy route /mcp to the api?)"; fi
code=$(curl "${CURL_OPTS[@]}" -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://evil.example' -H 'Content-Type: application/json' -d "$ping" "$BASE/mcp" 2>/dev/null) || true
code=${code:-000}
if [[ "$code" == "403" ]]; then ok "POST /mcp with a foreign Origin -> 403"; else fail "POST /mcp with a foreign Origin -> $code, expected 403"; fi

if ((fails > 0)); then echo "$fails check(s) failed" >&2; exit 1; fi
echo "all checks passed"
