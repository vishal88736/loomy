#!/usr/bin/env bash
# Exercise the local fixture stack through the same Caddy routing as deployment.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f deploy/compose.yaml)
export LOOMY_HTTP_PORT="${LOOMY_HTTP_PORT:-3000}"
origin="http://localhost:$LOOMY_HTTP_PORT"
# Only the local test origin bypasses any configured outbound proxy.
local_curl() { curl --noproxy localhost,127.0.0.1 "$@"; }
"${compose[@]}" up --build --wait --wait-timeout 120

local_curl --fail --silent --show-error --retry 5 --retry-connrefused --retry-delay 1 "$origin/api/health" >/dev/null
for path in / /sw.js /api/loomy/bots; do
  headers=$(local_curl --silent --show-error --dump-header - --output /dev/null "$origin$path" | tr -d '\r')
  grep -iq '^x-content-type-options: nosniff$' <<< "$headers"
  grep -iq '^x-frame-options: SAMEORIGIN$' <<< "$headers"
  grep -iq '^referrer-policy: strict-origin-when-cross-origin$' <<< "$headers"
  grep -iq '^strict-transport-security: max-age=31536000$' <<< "$headers"
  grep -iq "^content-security-policy: .*frame-ancestors 'self'" <<< "$headers"
  if grep -iq '^x-powered-by:' <<< "$headers"; then exit 1; fi
  if [[ "$path" == /sw.js ]]; then
    grep -iq "^content-security-policy: .*script-src 'self'" <<< "$headers"
  fi
done
# The API must fail closed and accept only the explicit local fixture tokens.
status=$(local_curl --silent --output /dev/null --write-out '%{http_code}' "$origin/api/loomy/bots")
test "$status" = 401
local_curl --fail --silent --show-error \
  -H 'Authorization: Bearer fixture-alice' "$origin/api/loomy/bots" >/dev/null
bot_id=$(local_curl --fail --silent --show-error \
  -H 'Authorization: Bearer fixture-alice' -H 'Content-Type: application/json' \
  -d '{"name":"Compose smoke","instructions":""}' "$origin/api/loomy/bots" | jq -er .id)
run_id=$(local_curl --fail --silent --show-error \
  -H 'Authorization: Bearer fixture-alice' -H 'Content-Type: application/json' \
  -d '{"prompt":"Hello from Compose"}' "$origin/api/loomy/bots/$bot_id/runs" | jq -er .id)
events_url="$origin/api/loomy/bots/$bot_id/runs/$run_id/events"
status=$(local_curl --silent --output /dev/null --write-out '%{http_code}' \
  -H 'Authorization: Bearer fixture-bob' "$events_url")
test "$status" = 404
events=$(local_curl --fail --no-buffer --silent --show-error --max-time 60 \
  -H 'Authorization: Bearer fixture-alice' "$events_url")
grep -q '"type":"text"' <<< "$events"
grep -q '"status":"completed"' <<< "$events"
cursor=$(awk '/^id: / {last=$2} END {print last}' <<< "$events")
test -n "$cursor"
replayed=$(local_curl --fail --silent --show-error --max-time 10 \
  -H "Last-Event-ID: $cursor" -H 'Authorization: Bearer fixture-alice' "$events_url")
test -z "$replayed"
# Reopen the durable event journal after restarting the native runner.
"${compose[@]}" restart -t 45 api
"${compose[@]}" up --no-build --wait --wait-timeout 120
# HTTP health can return before Rivet recovers the owner actor. Give the
# cold replay the same bounded wait as the initial event stream.
after_restart=$(local_curl --fail --silent --show-error --max-time 60 \
  --write-out '%{stderr}Post-restart event replay took %{time_total}s\n' \
  -H 'Authorization: Bearer fixture-alice' "$events_url")
grep -q '"status":"completed"' <<< "$after_restart"
test "$(awk '/^id: / {last=$2} END {print last}' <<< "$after_restart")" = "$cursor"

# Exercise actual Chromium in the API image, not a mocked screenshot.
session_id=$(local_curl --fail --silent --show-error --max-time 60 \
  -H 'Authorization: Bearer fixture-alice' -X POST \
  "$origin/api/loomy/bots/$bot_id/runs/$run_id/browser" | jq -er .id)
browser_url="$origin/api/loomy/browser/$session_id"
local_curl --fail --silent --show-error -H 'Authorization: Bearer fixture-alice' -X POST "$browser_url/takeover" >/dev/null
local_curl --fail --silent --show-error -H 'Authorization: Bearer fixture-alice' -X POST "$browser_url/fixture-sign-in" >/dev/null
local_curl --fail --silent --show-error -H 'Authorization: Bearer fixture-alice' -X POST "$browser_url/hand-back" >/dev/null
artifact_id=$(local_curl --fail --silent --show-error \
  -H 'Authorization: Bearer fixture-alice' -X POST "$browser_url/screenshot" | jq -er .id)
artifact_url="$origin/api/loomy/artifacts/$artifact_id"
content_type=$(local_curl --fail --silent --show-error --output /dev/null --write-out '%{content_type}' \
  -H 'Authorization: Bearer fixture-alice' "$artifact_url")
test "$content_type" = image/png
status=$(local_curl --silent --output /dev/null --write-out '%{http_code}' \
  -H 'Authorization: Bearer fixture-bob' "$artifact_url")
test "$status" = 404
local_curl --fail --silent --show-error -H 'Authorization: Bearer fixture-alice' -X POST "$browser_url/close" >/dev/null
printf 'Compose smoke passed: web health, authenticated streaming, reconnect, runner restart, Chromium screenshot, owner isolation.\n'
