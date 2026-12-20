#!/usr/bin/env bash
# Run under the SSM document's exclusive lock, from the existing production checkout.
set -euo pipefail
target=$1
shift
previous=$(git rev-parse HEAD)
config=/run/loomy/deploy.env
backup=
unset LOOMY_VAPID_PRIVATE_KEY
test "$target" = "$(git rev-parse FETCH_HEAD)"
test -z "$(git status --porcelain)"
test "$(id -u)" = 0
mountpoint -q /srv/loomy/state

compose() {
  docker compose --env-file "$config" -f deploy/compose.yaml -f deploy/compose.production.yaml "$@"
}

smoke() {
  # Git replaces the bind-mounted file. Feed the checked-out bytes directly on release and rollback.
  if ! git diff --quiet "$previous" "$target" -- deploy/Caddyfile; then
    compose exec -T caddy caddy reload --config - --adapter caddyfile < deploy/Caddyfile
  fi
  local mode=
  if grep -q '^LOOMY_PASSWORD_TEST_ACCOUNT=' "$config"; then mode=--password-test; fi
  local origin auth_mode google_enabled
  origin=$(grep '^LOOMY_PUBLIC_ORIGIN=' "$config" | cut -d"'" -f2 || true)
  auth_mode=$(grep '^LOOMY_AUTH_MODE=' "$config" | cut -d"'" -f2 || true)
  google_enabled=$(grep '^LOOMY_GOOGLE_AUTH_ENABLED=' "$config" | cut -d"'" -f2 || true)
  if [[ "$auth_mode" == "cognito" && "$google_enabled" == "true" ]]; then auth_mode=cognito-google; fi
  LOOMY_PUBLIC_ORIGIN="${origin:-https://loomy.example.com}" SMOKE_AUTH_MODE="${auth_mode:-cognito}" bash deploy/smoke-production.sh "$mode"
}

# Reclaim old layers on the dedicated builder without touching tagged images or volumes.
prepare_build_space() {
  local root available minimum=$((10 * 1024 * 1024))
  root=$(docker info --format '{{.DockerRootDir}}')
  docker image prune --force | tail -n 1
  available=$(df -Pk "$root" | awk 'NR == 2 { print $4 }')
  if (( available < minimum )); then
    docker builder prune --all --force | tail -n 1
  else
    docker builder prune --all --force --filter until=24h | tail -n 1
  fi
  available=$(df -Pk "$root" | awk 'NR == 2 { print $4 }')
  echo "Docker storage available before build: $((available / 1024)) MiB."
  if (( available < minimum )); then
    echo "Less than 10 GiB free after cleanup. Leaving the running deployment in place." >&2
    return 1
  fi
}

# Recover the volatile environment after reboot. Secret rotation remains a separate operation.
if [[ ! -f "$config" ]]; then
  python3 deploy/prepare-env.py "$@"
fi
test "$(stat -c %a "$config")" = 600
for service in api web; do
  image=$(docker inspect --format '{{.Image}}' "loomy-$service-1")
  docker tag "$image" "loomy-$service:previous"
done
prepare_build_space

rollback() {
  trap - EXIT
  echo "Deployment failed. Restoring $previous." >&2
  git checkout --detach "$previous"
  if [[ -n "$backup" ]]; then mv "$backup" "$config"; fi
  for service in api web; do
    docker tag "loomy-$service:previous" "loomy-$service:latest"
  done
  compose up --no-build --wait --wait-timeout 180
  smoke
  exit 1
}

trap rollback EXIT
git checkout --detach "$target"
# Always snapshot and refresh private environment so rotated or newly added secrets
# take effect even when deploy/prepare-env.py is unchanged.
snapshot=$(mktemp "$config.XXXXXX")
cp "$config" "$snapshot"
backup=$snapshot
python3 deploy/prepare-env.py "$@"
test "$(stat -c %a "$config")" = 600
env_changed=0
if ! cmp -s "$backup" "$config"; then env_changed=1; fi
# Only skip the API build when the shared workspace, dependency manifests, and rendered env are unchanged.
if [[ "$env_changed" -eq 0 ]] &&
   git diff --quiet "$previous" "$target" -- . ':(exclude)apps/web/**' ':(exclude)docs/**' ':(exclude)README.md' ':(exclude).github/**' &&
   git diff --quiet "$previous" "$target" -- apps/web/package.json; then
  compose up --build --no-deps --wait --wait-timeout 180 web
else
  bash deploy/deploy-host.sh --production
fi
smoke
trap - EXIT
if [[ -n "$backup" ]]; then rm -f "$backup"; fi
echo "Deployed $target (previously $previous)."
