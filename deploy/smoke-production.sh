#!/usr/bin/env bash
# Credential-free checks against Loomy's own deployed origin.
set -euo pipefail
origin=${LOOMY_PUBLIC_ORIGIN:-${1:-https://loomy.example.com}}
origin=${origin%/}
http_origin=http://${origin#https://}
mode=${SMOKE_AUTH_MODE:-cognito}
if [[ "${1:-}" == "--password-test" ]]; then mode=oauth-password-test; fi
redirect=$(curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{redirect_url}' "$http_origin/")
[[ "$redirect" == "$origin/" ]] || { echo "HTTP did not redirect to $origin/" >&2; exit 1; }
curl --fail --silent --show-error --max-time 15 "$origin/api/health" >/dev/null
landing=$(curl --fail --silent --show-error --max-time 15 "$origin/")
[[ "$landing" == *'href="/sign-in"'* && "$landing" != *'type="password"'* ]] ||
  { echo 'Public landing page must link to sign-in and omit password fields' >&2; exit 1; }
signin=$(curl --fail --silent --show-error --max-time 15 "$origin/sign-in")
if [[ "$mode" == "cognito" ]]; then
  [[ "$signin" == *'type="password"'* ]] || { echo 'Cognito sign-in form is missing' >&2; exit 1; }
elif [[ "$mode" == "cognito-google" ]]; then
  [[ "$signin" == *'Sign in with Google'* && "$signin" != *'type="password"'* ]] ||
    { echo 'Cognito Google sign-in mismatch' >&2; exit 1; }
elif [[ "$mode" == "oauth-password-test" ]]; then
  [[ "$signin" == *'Sign in with Google'* && "$signin" == *'type="password"'* ]] ||
    { echo 'Production OAuth test account sign-in is missing' >&2; exit 1; }
else
  [[ "$signin" == *'Sign in with Google'* && "$signin" != *'type="password"'* ]] ||
    { echo 'Production sign-in page mismatch' >&2; exit 1; }
fi
for path in /api/loomy/bots /api/loomy/browser/invalid /api/loomy/artifacts/invalid; do
  status=$(curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' "$origin$path")
  [[ "$status" == 401 ]] || { echo "Unauthenticated route failed closed check: $path ($status)" >&2; exit 1; }
done
printf 'HTTPS, redirect, health, sign-in, and unauthenticated route checks passed for %s.\n' "$origin"
