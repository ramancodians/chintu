#!/usr/bin/env bash
set -euo pipefail
umask 077

readonly APP_ROOT=/opt/dentnode/apps/chintu.co
readonly APP_CONTAINER=chintu-app
readonly STATE_FILE="$APP_ROOT/state/release"
readonly REGISTRY_IMAGE_PATTERN='^ghcr\.io/ramancodians/chintu@sha256:[0-9a-f]{64}$'
readonly LOCAL_IMAGE_PATTERN='^sha256:[0-9a-f]{64}$'

die() { printf '%s\n' "$*" >&2; exit 1; }
valid_image() { [[ "$1" =~ $REGISTRY_IMAGE_PATTERN || "$1" =~ $LOCAL_IMAGE_PATTERN ]]; }

need_root_file() {
  local path=$1
  [[ -f "$path" && ! -L "$path" && "$(stat -c '%u' "$path")" == 0 ]] ||
    die "Missing root-owned file: $path"
  if find "$path" -maxdepth 0 -perm /022 -print -quit | grep -q .; then
    die "File must be writable by root only: $path"
  fi
}

need_secret_file() {
  need_root_file "$1"
  [[ "$(stat -c '%a' "$1")" == 600 ]] || die "Expected mode 0600: $1"
}

read_release() {
  current_image=
  previous_image=
  if [[ -e "$STATE_FILE" ]]; then
    need_root_file "$STATE_FILE"
    current_image=$(sed -n 's/^current_image=//p' "$STATE_FILE")
    previous_image=$(sed -n 's/^previous_image=//p' "$STATE_FILE")
    valid_image "$current_image" || die 'Invalid current image in release state'
    [[ -z "$previous_image" ]] || valid_image "$previous_image" || die 'Invalid previous image in release state'
  fi
}

write_release() {
  local temp
  temp=$(mktemp "$APP_ROOT/state/release.XXXXXX")
  printf 'current_image=%s\nprevious_image=%s\n' "$1" "$2" > "$temp"
  mv -fT "$temp" "$STATE_FILE"
}

compose() {
  docker compose --env-file "$APP_ROOT/env/release.env" -f "$APP_ROOT/compose.yaml" "$@"
}

wait_healthy() {
  local container=$1 attempt health
  for ((attempt = 0; attempt < 40; attempt++)); do
    health=$(docker inspect --format '{{.State.Health.Status}}' "$container" 2>/dev/null) || health=unavailable
    [[ "$health" != healthy ]] || return 0
    sleep 3
  done
  echo "Health check timed out for $container" >&2
  return 1
}

require_database() {
  local container
  container=$(compose ps -q db)
  [[ -n "$container" ]] || die 'Initialize the Chintu PostgreSQL service before deploying.'
  wait_healthy "$container"
}

migrate() {
  export APP_IMAGE=$1
  require_database
  compose run --rm --no-deps --pull never migrate
  compose exec -T db psql -X -v ON_ERROR_STOP=1 -U chintu_admin -d chintu <<'SQL'
REVOKE ALL PRIVILEGES ON TABLE public._prisma_migrations FROM chintu_runtime;
SQL
}

start_app() {
  export APP_IMAGE=$1
  compose up -d --no-deps --pull never app && wait_healthy "$APP_CONTAINER"
}

status() {
  printf 'current_image=%s\nprevious_image=%s\n' "$current_image" "$previous_image"
  local health
  health=$(docker inspect --format '{{.State.Health.Status}}' "$APP_CONTAINER" 2>/dev/null) || health=not_running
  printf 'app_health=%s\n' "$health"
}

deploy() {
  local target=$1
  docker image inspect "$target" >/dev/null || die 'Chintu release image is missing from the VPS'
  migrate "$target"
  if ! start_app "$target"; then
    # Restore the previous executable only for releases with a compatible database schema.
    # The deploy workflow and cutover require this compatibility before the release.
    if [[ -n "$current_image" ]]; then
      start_app "$current_image" || echo 'Previous image also failed its health check.' >&2
    fi
    die 'Candidate app failed its readiness check.'
  fi
  if [[ "$target" != "$current_image" ]]; then
    write_release "$target" "$current_image"
    read_release
  fi
  status
}

rollback() {
  [[ -n "$previous_image" ]] || die 'No previous Chintu image recorded'
  local old_current=$current_image
  if ! start_app "$previous_image"; then
    start_app "$old_current" || echo 'Current image also failed its health check.' >&2
    die 'Previous image failed its readiness check.'
  fi
  write_release "$previous_image" "$old_current"
  read_release
  status
}

usage() { die 'usage: deploy.sh deploy <registry-digest> | deploy-local <image-id> | status | rollback'; }

[[ "$EUID" == 0 ]] || die 'Run as root'
cd "$APP_ROOT"
need_root_file "$APP_ROOT/compose.yaml"
need_root_file "$APP_ROOT/env/release.env"
for file in postgres migration runtime; do need_secret_file "$APP_ROOT/env/$file.env"; done
[[ -d "$APP_ROOT/state" && ! -L "$APP_ROOT/state" && "$(stat -c '%u:%a' "$APP_ROOT/state")" == 0:700 ]] ||
  die 'Expected a root-owned state directory with mode 0700'
exec 9>"$APP_ROOT/state/deploy.lock"
flock -x 9
read_release

case "${1:-}" in
  deploy)
    [[ $# == 2 ]] || usage
    [[ "$2" =~ $REGISTRY_IMAGE_PATTERN ]] || usage
    if [[ "${DENTNODE_IMAGE_PREPULLED:-0}" != 1 ]]; then docker pull "$2"; fi
    deploy "$2"
    ;;
  deploy-local)
    [[ $# == 2 ]] || usage
    [[ "$2" =~ $LOCAL_IMAGE_PATTERN ]] || usage
    deploy "$2"
    ;;
  status) [[ $# == 1 ]] || usage; status ;;
  rollback) [[ $# == 1 ]] || usage; rollback ;;
  *) usage ;;
esac
