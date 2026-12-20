#!/usr/bin/env bash
# Exercise rollout and rollback against a disposable checkout, without Docker or AWS.
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/rollout.sh"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"
sed "s|^config=/run/loomy/deploy.env$|config=$fixture/deploy.env|" "$script" > rollout.sh
script="$fixture/rollout.sh"
echo existing > deploy.env
chmod 600 deploy.env
export log="$fixture/events"
git init -q source
cd source
git config user.email fixture@example.com
git config user.name Test
mkdir -p deploy apps/web
echo 'original proxy' > deploy/Caddyfile
echo 'echo smoke >> "$log"' > deploy/smoke-production.sh
echo 'echo full >> "$log"' > deploy/deploy-host.sh
echo 'echo "${FAKE_SECRET:-existing}" > "$config"' > deploy/prepare-env.py
git add .
git commit -qm initial
old=$(git rev-parse HEAD)
echo changed > apps/web/page.tsx
git add .
git commit -qm web
web=$(git rev-parse HEAD)
echo 'echo rendered > "$config"' > deploy/prepare-env.py
git add deploy/prepare-env.py
git commit -qm renderer
renderer=$(git rev-parse HEAD)
echo 'updated proxy' > deploy/Caddyfile
echo 'exit 1' >> deploy/smoke-production.sh
git commit -qam broken
broken=$(git rev-parse HEAD)
git checkout -q --detach "$old"

# Stub host prerequisites only. The checkout and smoke scripts are real.
id() { echo 0; }
mountpoint() { return 0; }
stat() { echo 600; }
python3() {
  test "$1" = deploy/prepare-env.py
  echo refresh >> "$log"
  source "$1"
}
grep() { return 1; }
df() {
  test "$*" = "-Pk /fixture/docker"
  echo 'Filesystem 1024-blocks Used Available Capacity Mounted'
  echo "fixture 41943040 0 $(cat "$fixture/free") 0% /fixture/docker"
}
docker() {
  echo "$*" >> "$log"
  case "$*" in
    'info --format {{.DockerRootDir}}') echo /fixture/docker ;;
    'image prune --force'|'builder prune --all --force --filter until=24h') ;;
    'builder prune --all --force') echo "$after_prune" > "$fixture/free" ;;
    *'exec -T caddy caddy reload --config - --adapter caddyfile') cat >> "$log" ;;
    *prune*) echo "Unsafe prune command: $*" >&2; return 1 ;;
  esac
}
export fixture after_prune=0
export -f id mountpoint stat python3 grep docker df
echo "$web" > .git/FETCH_HEAD
if bash "$script" "$broken"; then exit 1; fi
test ! -e "$log"

# A full disk must stop the rollout before checkout or any container update.
echo 1024 > "$fixture/free"
if bash "$script" "$web"; then exit 1; fi
test "$(git rev-parse HEAD)" = "$old"
test "$(command grep -c '^builder prune --all --force$' "$log")" = 1
if command grep -Eq '^compose |^full$|^smoke$' "$log"; then exit 1; fi

# Retag both running images before pruning dangling layers. Leave recent cache on healthy hosts.
: > "$log"
echo 16777216 > "$fixture/free"
bash "$script" "$web"
test "$(git rev-parse HEAD)" = "$web"
awk '
  /^tag .*loomy-api:previous$/ {api=NR}
  /^tag .*loomy-web:previous$/ {web=NR}
  /^image prune --force$/ {images=NR}
  /^builder prune --all --force --filter until=24h$/ {cache=NR}
  /up --build/ {build=NR}
  END {exit !(api && web && api < images && web < images && images < cache && cache < build)}
' "$log"
command grep -q 'up --build --no-deps .* web' "$log"
if command grep -q 'caddy reload' "$log"; then exit 1; fi
test "$(cat "$fixture/deploy.env")" = existing

# Low disk triggers full cache cleanup. A subsequent smoke failure can still roll back.
# Even when prepare-env.py is unchanged, secrets are refreshed and rolled back on failure.
echo 1024 > "$fixture/free"
after_prune=12582912
echo "$broken" > .git/FETCH_HEAD
if FAKE_SECRET=rotated bash "$script" "$broken"; then exit 1; fi
test "$(command grep -c '^builder prune --all --force$' "$log")" = 1
test "$(git rev-parse HEAD)" = "$web"
command grep -q '^full$' "$log"
command grep -q 'tag loomy-api:previous loomy-api:latest' "$log"
command grep -q 'tag loomy-web:previous loomy-web:latest' "$log"
command grep -q 'up --no-build --wait' "$log"
test "$(command grep ' proxy$' "$log")" = $'updated proxy\noriginal proxy'
test "$(command grep -c '^smoke$' "$log")" = 3
# Failed deployment restores the previous environment. A good retry keeps the new one.
test "$(cat "$fixture/deploy.env")" = existing
test "$(command grep -c '^refresh$' "$log")" = 2
# A secret rotation with an unchanged prepare-env.py must still refresh deploy.env.
echo "$web" > .git/FETCH_HEAD
FAKE_SECRET=rotated bash "$script" "$web"
test "$(cat "$fixture/deploy.env")" = rotated
test "$(command grep -c '^refresh$' "$log")" = 3
echo "$renderer" > .git/FETCH_HEAD
bash "$script" "$renderer"
test "$(cat "$fixture/deploy.env")" = rendered
test "$(command grep -c '^refresh$' "$log")" = 4
test -z "$(find "$fixture" -name 'deploy.env.*')"
echo 'Rollout checks passed.'
