#!/usr/bin/env bash
# Start a reviewed production build on the EC2 host using an authorized SSM session.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${1:-}" != "--production" && "${1:-}" != "--verified-live-gates" ]]; then
  echo "Pass --production to deploy the public OAuth build." >&2
  exit 1
fi
if [[ "$(id -u)" != 0 ]]; then
  echo "Run as the host administrator (SSM)." >&2
  exit 1
fi
if ! mountpoint -q /srv/loomy/state; then
  echo "Missing EBS state mount; refusing to create transient data on the root disk." >&2
  exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet || [[ -n "$(git ls-files --others --exclude-standard)" ]]; then
  echo "Deploy from a clean, reviewed Git commit." >&2
  exit 1
fi
config=/run/loomy/deploy.env
[[ -f "$config" && "$(stat -c %a "$config")" == 600 ]] || {
  echo "Run deploy/prepare-env.py first." >&2; exit 1;
}
# The Amazon Linux Docker package lacks the Buildx plugin required by the pinned Compose release.
buildx_version=$(docker buildx version 2>/dev/null || true)
if [[ "$buildx_version" != *" v0.29.1 "* ]]; then
  buildx_archive=$(mktemp)
  trap 'rm -f "$buildx_archive"' EXIT
  curl --proto '=https' --fail --silent --show-error --location \
    https://github.com/docker/buildx/releases/download/v0.29.1/buildx-v0.29.1.linux-amd64 \
    --output "$buildx_archive"
  printf '%s  %s\n' 7d2d7d6d4680aa349614965aaa33ccec43f1a9a21e908a5ce4cb6adfa5ad5141 "$buildx_archive" |
    sha256sum --check
  install -m 0755 "$buildx_archive" /usr/local/lib/docker/cli-plugins/docker-buildx
fi
# Compose's shell environment overrides --env-file; use only the prepared values.
unset GOOGLE_OAUTH_CLIENT_ID
unset GOOGLE_OAUTH_CLIENT_SECRET
unset GOOGLE_OAUTH_TOKEN_KEY
unset NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY SARVAM_API_KEY SARVAM_DICTATION_API_KEY TAVILY_API_KEY LOOMY_VAPID_PRIVATE_KEY COMPOSIO_API_KEY RIVET_TOKEN LOOMY_PASSWORD_TEST_ACCOUNT
unset AWS_REGION LOOMY_AGENTCORE_BROWSER_IDENTIFIER LOOMY_ARTIFACTS_BUCKET RIVET_BUCKET LOOMY_LOG_GROUP LOOMY_STATE_DIR
unset LOOMY_PUBLIC_ORIGIN LOOMY_AUTH_MODE LOOMY_MODEL_PROVIDER LOOMY_BEDROCK_MODEL LOOMY_TOOL_PROVIDER LOOMY_COGNITO_USER_POOL_ID LOOMY_COGNITO_CLIENT_ID LOOMY_COGNITO_DOMAIN LOOMY_GOOGLE_AUTH_ENABLED LOOMY_USERS_TABLE LOOMY_DEFAULT_FREE_TOKENS LOOMY_WEEKLY_TOKEN_LIMIT LOOMY_HOST
compose=(docker compose --env-file "$config" -f deploy/compose.yaml -f deploy/compose.production.yaml)
"${compose[@]}" config --quiet
"${compose[@]}" up --detach --wait --wait-timeout 90 rivet
# The standalone control plane creates the namespace, but requires the runner pool before registration.
"${compose[@]}" exec -T rivet sh -s <<'BOOTSTRAP_RIVET'
set -eu
pool_url='http://127.0.0.1:6420/pools/default?namespace=default'
status=$(curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' \
  --header "Authorization: Bearer $RIVET__AUTH__ADMIN_TOKEN" "$pool_url")
case "$status" in
  200) ;;
  404)
    curl --fail --silent --show-error --max-time 15 --output /dev/null --request PUT \
      --header "Authorization: Bearer $RIVET__AUTH__ADMIN_TOKEN" \
      --header 'Content-Type: application/json' --data '{}' "$pool_url"
    ;;
  *) printf 'Rivet runner pool lookup failed (HTTP %s).\n' "$status" >&2; exit 1 ;;
esac
BOOTSTRAP_RIVET
"${compose[@]}" up --build --wait --wait-timeout 180
printf 'Running reviewed commit %s. Verify DNS, TLS, auth and unattended run before release.\n' "$(git rev-parse HEAD)"
