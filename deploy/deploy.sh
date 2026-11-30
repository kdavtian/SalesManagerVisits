#!/usr/bin/env bash
# Simple deploy script — run this ON THE DROPLET from inside the repo
# checkout (e.g. /opt/field-visits). Pulls the latest code, downloads the
# app image GitHub built for that commit, runs migrations, and restarts the stack.
#
# The image is built on GitHub, not here (owner, 2026-11-30): building it on this 1 GB droplet used all its memory and the live
# app stopped answering for ~20 minutes. .github/workflows/docker-image.yml builds every commit on main and pushes
# ghcr.io/kdavtian/salesmanagervisits:<commit>; this script waits for that image (up to 20 min, for a deploy started right after
# a merge), downloads it and tags it as the local app image, so every docker compose command below uses it unchanged.
# Needs a one-time `docker login ghcr.io` on the droplet (docs/deployment.md).
#
# Fast by default (owner, 2026-10-21: "deploy takes forever"): never re-runs the integration test suite or the UI regression check,
# because GitHub Actions CI already ran both on this exact commit before it could be merged -- and a run on the droplet adds nothing
# CI cannot see (it uses an empty throw-away database, not your real data, and the same Postgres 16). It used to switch itself to the
# full run whenever a deploy added a migration; that cost 8-15 minutes on this small server and printed hundreds of log lines.
# What stays every time, and is the real protection: migrations (must succeed, run BEFORE the new app starts) and verify:deployment
# (health + served assets: catches "the deploy itself broke", which CI structurally can't see). Each step prints how long it took.
#   ./deploy/deploy.sh          # fast (default)
#   ./deploy/deploy.sh --full   # also run the whole test suite + UI checks here (slow; only when you want a second opinion)
#   ./deploy/deploy.sh --skip-backup   # do not take the quick database dump before new migrations (not recommended)
#   ./deploy/deploy.sh --build-here    # build the image on the droplet as before (emergency only: slow, and the app may stall)
#   ./deploy/deploy.sh --no-pull       # deploy the commit checked out now (a rollback: git checkout <sha> first), no git pull
# When the new code brings migrations the database has not applied yet, a quick database dump is taken first
# (backups/pre-deploy-<time>.sql.gz, newest 5 kept, at most 14 days); if that dump fails the deploy STOPS before anything changes.
set -euo pipefail
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")" # this script, by full path (re-run after a pull below)
cd "$(dirname "$0")/.."
LAST_DEPLOY_SHA_FILE=".last-deploy-sha"

MODE="auto"
SKIP_BACKUP=false
BUILD_HERE=false
NO_PULL=false
for arg in "$@"; do
  case "$arg" in
    --full) MODE="full" ;;
    --fast) MODE="fast" ;; # same as the default; kept so older habits and notes still work
    --skip-backup) SKIP_BACKUP=true ;;
    --build-here) BUILD_HERE=true ;;
    --no-pull) NO_PULL=true ;;
    *)
      echo "Usage: $0 [--full|--fast] [--skip-backup] [--build-here] [--no-pull]" >&2
      exit 1
      ;;
  esac
done

if [ ! -f .env ]; then
  echo "Missing .env — copy .env.example to .env and fill it in first." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

if [ -z "${JWT_SECRET:-}" ] || [ "${#JWT_SECRET}" -lt 16 ]; then
  echo "JWT_SECRET is missing or shorter than 16 characters in .env — refusing to deploy." >&2
  echo "Generate one with: openssl rand -base64 32" >&2
  exit 1
fi

if [ -z "${POSTGRES_PASSWORD:-}" ] || [ "${POSTGRES_PASSWORD}" = "fieldvisits" ]; then
  echo "POSTGRES_PASSWORD is unset or still the default 'fieldvisits' in .env — refusing to deploy." >&2
  echo "Set a strong POSTGRES_PASSWORD before deploying to production." >&2
  exit 1
fi

# Prints "    <step> took Ns" so it is visible where the time goes.
STEP_START=$SECONDS
step_done() { echo "    ($1: $((SECONDS - STEP_START))s)"; STEP_START=$SECONDS; }

# The app version a commit carries (client/public/js/version.js), for the one-line "was -> now" the owner reads.
version_of() { git show "$1:client/public/js/version.js" 2>/dev/null | sed -n "s/.*APP_VERSION *= *['\"]\([^'\"]*\)['\"].*/\1/p" | head -1; }
# (a re-run after the pull below keeps the version the deploy started from)
OLD_VERSION="${DEPLOY_OLD_VERSION:-$(version_of HEAD)}"

PREV_SHA=""
if [ -f "$LAST_DEPLOY_SHA_FILE" ]; then
  PREV_SHA="$(cat "$LAST_DEPLOY_SHA_FILE")"
fi

if [ "$NO_PULL" = true ] || [ -n "${DEPLOY_REEXEC:-}" ]; then
  [ -z "${DEPLOY_REEXEC:-}" ] && echo "==> Deploying the commit checked out now (--no-pull): $(git log --oneline -1)"
else
  echo "==> Pulling latest code"
  SCRIPT_BEFORE="$(git hash-object "$SELF")"
  git pull --ff-only
  # bash keeps reading the OLD copy of this script after the pull replaced it (review 2026-11-30): when the pull changed it, start
  # the new copy instead, so a fix to the deploy itself (like downloading the image instead of building it) applies at once
  if [ "$(git hash-object "$SELF")" != "$SCRIPT_BEFORE" ]; then
    echo "==> deploy.sh itself changed: running the new version"
    DEPLOY_REEXEC=1 DEPLOY_OLD_VERSION="$OLD_VERSION" exec "$SELF" "$@"
  fi
fi
NEW_SHA="$(git rev-parse HEAD)"

RUN_FULL=false
[ "$MODE" = "full" ] && RUN_FULL=true
if [ -n "$PREV_SHA" ] && git cat-file -e "$PREV_SHA" 2>/dev/null; then
  NEW_MIGRATIONS="$(git diff --diff-filter=A --name-only "$PREV_SHA" "$NEW_SHA" -- server/migrations/ | wc -l | tr -d ' ')"
  echo "==> $NEW_MIGRATIONS new migration file(s) since the last deploy (applied below, before the new app starts)"
fi
NEW_VERSION="$(version_of "$NEW_SHA")"
echo "==> Version: ${OLD_VERSION:-?} -> ${NEW_VERSION:-?}"
step_done "pull"

# One-off containers (`docker compose run`: migrations, the full test run) normally remove themselves. If the SSH session
# drops mid-run (a phone deploy), the container is orphaned and keeps running, unhealthy, for days and eats memory on this
# small server (two of them were found after 3 days). Remove any left over from earlier deploys, only this project's.
echo "==> Removing leftover one-off containers from earlier runs"
LEFTOVER="$(docker ps -aq --filter "label=com.docker.compose.oneoff=True" --filter "label=com.docker.compose.project.working_dir=$PWD")"
if [ -n "$LEFTOVER" ]; then
  # shellcheck disable=SC2086
  docker rm -f $LEFTOVER > /dev/null
  echo "    removed $(echo "$LEFTOVER" | wc -l | tr -d ' ') leftover container(s)"
fi

# The name docker compose gives the app image (field-visits-app); the downloaded image is tagged with it, so `docker compose
# run/up app` below (and any later manual `docker compose up -d`) use it without building.
LOCAL_IMAGE="$(docker compose config --images app 2>/dev/null | grep -- '-app$' | head -1 || true)" # (the list also names db)
LOCAL_IMAGE="${LOCAL_IMAGE:-field-visits-app}"
REMOTE_REPO="${APP_IMAGE_REPO:-ghcr.io/kdavtian/salesmanagervisits}"
if [ "$BUILD_HERE" = true ]; then
  echo "==> Building app image HERE (--build-here: slow on this server, the live app may stall while it runs)"
  docker compose build app
  step_done "build"
else
  REMOTE_IMAGE="$REMOTE_REPO:$NEW_SHA"
  echo "==> Downloading the app image GitHub built for this commit ($REMOTE_IMAGE)"
  # a deploy started right after a merge: GitHub may still be building it (about 5 minutes); wait up to 20 minutes
  PULL_DEADLINE=$((SECONDS + 1200))
  DENIED_SINCE=""
  until PULL_OUT="$(docker pull -q "$REMOTE_IMAGE" 2>&1)"; do
    # "denied" means not logged in (or an expired token) -- or, before GitHub's very first build, that the package does not exist
    # yet (a cold first build can take 10+ minutes): give it 15 minutes
    if echo "$PULL_OUT" | grep -qiE "unauthorized|denied|authentication required|no basic auth"; then
      DENIED_SINCE="${DENIED_SINCE:-$SECONDS}"
      if [ $((SECONDS - DENIED_SINCE)) -ge 900 ]; then
        echo "STOPPED: GitHub's registry (ghcr.io) refuses the download: $PULL_OUT" >&2
        echo "Most likely the droplet is not logged in to it (or its token expired). The running app was not changed." >&2
        echo "Log in once (docs/deployment.md, 'Images from GitHub'):  echo <token> | docker login ghcr.io -u kdavtian --password-stdin" >&2
        exit 1
      fi
    fi
    if [ "$SECONDS" -ge "$PULL_DEADLINE" ]; then
      echo "STOPPED: GitHub has no image for $NEW_SHA after 20 minutes (its 'Docker image' build failed or did not run)." >&2
      echo "The running app was not changed. Check the build on GitHub (Actions > Docker image); if it failed, fix it and" >&2
      echo "deploy again. Emergency only: ./deploy/deploy.sh --build-here" >&2
      exit 1
    fi
    echo "    not ready yet (GitHub is probably still building it); trying again in 30 s"
    sleep 30
  done
  # keep the image the RUNNING app container uses as <name>:previous (a rollback when the new one misbehaves; docs/deployment.md).
  # From the container, not the tag: a deploy that stopped after retagging and before starting would otherwise save the unstarted
  # image on the retry (Codex review). No running app container (first deploy): nothing to keep.
  RUNNING_APP="$(docker compose ps -q app 2>/dev/null | head -1 || true)"
  RUNNING_IMAGE_ID="$( [ -n "$RUNNING_APP" ] && docker inspect -f '{{.Image}}' "$RUNNING_APP" 2>/dev/null || true)"
  [ -n "$RUNNING_IMAGE_ID" ] && docker tag "$RUNNING_IMAGE_ID" "$LOCAL_IMAGE:previous" > /dev/null 2>&1 || true
  docker tag "$REMOTE_IMAGE" "$LOCAL_IMAGE"
  step_done "image download"
fi

echo "==> Starting database"
docker compose up -d db

echo "==> Waiting for database to accept connections"
until docker compose exec -T db pg_isready -U "${POSTGRES_USER:-fieldvisits}" >/dev/null 2>&1; do
  sleep 1
done

# A migration can change or drop data, and there is no undo: dump the database first when there is something to apply.
# Pending = a migration file in this checkout that schema_migrations does not list (the same rule `npm run migrate` uses).
PG_USER_="${POSTGRES_USER:-fieldvisits}"
PG_DB_="${POSTGRES_DB:-fieldvisits}"
dbq() { docker compose exec -T db psql -U "$PG_USER_" -d "$PG_DB_" -tA -v ON_ERROR_STOP=1 -c "$1"; }
HAS_MIGRATIONS_TABLE="$(dbq "SELECT to_regclass('public.schema_migrations') IS NOT NULL")" # set -e: unreachable db stops here
if [ "$HAS_MIGRATIONS_TABLE" = "t" ]; then
  PENDING="$(comm -23 <(find server/migrations -maxdepth 1 -name '*.sql' -printf '%f\n' | sort) <(dbq "SELECT filename FROM schema_migrations" | sort))"
else
  PENDING="" # a brand-new, empty database: nothing to lose
fi
if [ -n "$PENDING" ]; then
  echo "==> $(echo "$PENDING" | wc -l | tr -d ' ') migration(s) to apply: $(echo "$PENDING" | tr '\n' ' ')"
  if [ "$SKIP_BACKUP" = true ]; then
    echo "    --skip-backup: NO database dump before the migrations."
  else
    echo "==> Quick database dump before the migrations"
    mkdir -p backups
    PRE_DUMP="backups/pre-deploy-$(date +%Y%m%d-%H%M%S).sql.gz"
    if ! docker compose exec -T db pg_dump -U "$PG_USER_" --no-owner "$PG_DB_" | gzip > "$PRE_DUMP" \
       || [ "$(wc -c < "$PRE_DUMP")" -lt 1024 ] \
       || ! gunzip -c "$PRE_DUMP" | tail -n 20 | grep -q "PostgreSQL database dump complete"; then
      rm -f "$PRE_DUMP"
      echo "STOPPED: the database dump before the migrations failed (disk full?). Nothing was changed: the old app is still" >&2
      echo "running on the old database. Fix the cause and deploy again (or ./deploy/deploy.sh --skip-backup, not recommended)." >&2
      exit 1
    fi
    echo "    saved $PRE_DUMP ($(( $(wc -c < "$PRE_DUMP") / 1024 )) KB)"
    # keep the newest 5, and none older than 14 days: each is a full copy, on the database's own disk
    find backups -maxdepth 1 -name 'pre-deploy-*.sql.gz' -mtime +14 -delete
    find backups -maxdepth 1 -name 'pre-deploy-*.sql.gz' | sort -r | tail -n +6 | xargs -r rm -f
    step_done "pre-migration dump"
  fi
fi

echo "==> Running database migrations"
# Via a one-off container (docker compose run, not exec) so this runs
# against the *new* image's migrations before the app service itself is
# ever started -- migrating after starting it (the previous order) left a
# window where already-running requests could hit new code expecting a
# column/table the database didn't have yet, since nothing here waits for
# that gap to close before traffic can reach the app.
docker compose run --rm app npm run migrate
step_done "migrations"

if [ "$RUN_FULL" = true ]; then
  echo "==> Running unit tests"
  # Against a disposable `db-test` service (docker-compose.yml's own
  # "test" profile), NEVER the persistent `db` service above -- running the
  # integration suite directly against production once sent real push
  # notifications to real subscribed devices from fixture orders/checkins/
  # payments the tests created (see docs/incident-response.md's log for
  # 2026-09-17). `db-test` gets its own fresh migration run below,
  # independent of and after the real migration against `db` a few lines
  # up -- so this deploy's schema changes (e.g. new columns/tables) are
  # what the tests actually run against, without ever touching real data.
  # Torn down via a trap so a mid-run failure (set -e, e.g. a real test
  # failure) still removes the disposable container instead of leaking it.
  cleanup_db_test() {
    docker compose --profile test rm -sf db-test >/dev/null 2>&1 || true
  }
  trap cleanup_db_test EXIT

  docker compose --profile test up -d db-test
  until docker compose --profile test exec -T db-test pg_isready -U postgres >/dev/null 2>&1; do
    sleep 1
  done
  TEST_DATABASE_URL="postgres://postgres:postgres@db-test:5432/fieldvisits_test"
  docker compose run --rm -e DATABASE_URL="$TEST_DATABASE_URL" -e NODE_ENV=test app npm run migrate
  docker compose run --rm -e DATABASE_URL="$TEST_DATABASE_URL" -e NODE_ENV=test app npm test

  cleanup_db_test
  trap - EXIT
fi

echo "==> Starting app"
docker compose up -d app
step_done "start"

if [ "$RUN_FULL" = true ]; then
  echo "==> Running UI regression checks"
  docker compose exec -T app npm run verify:ui
fi

echo "==> Waiting for app health and checking served assets"
docker compose exec -T app npm run verify:deployment
step_done "health check"

# Only recorded once everything above has actually succeeded (set -e would
# have already exited on any failure) -- a failed deploy never gets to
# claim this commit as a known-good baseline for the next run's fast path.
echo "$NEW_SHA" > "$LAST_DEPLOY_SHA_FILE"

# Housekeeping: every deploy leaves build files behind (the droplet once had 10 GB of them on a 24 GB disk). Keep the
# newest 2 GB (so the next deploy stays fast), drop the rest. Cannot touch containers, images in use or volumes, and a
# failure here must never fail a deploy that already succeeded.
echo "==> Cleaning old build cache and old downloaded images"
docker builder prune --keep-storage 2gb -f > /dev/null 2>&1 || true
# keep this commit's image and the one deployed before it (for a quick rollback); drop older downloads and untagged leftovers
docker images "$REMOTE_REPO" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \
  | grep -v -e ":$NEW_SHA\$" ${PREV_SHA:+-e ":$PREV_SHA\$"} | xargs -r docker rmi > /dev/null 2>&1 || true
docker image prune -f > /dev/null 2>&1 || true

echo "==> Current status"
docker compose ps

echo
echo "OK: Field Visits ${NEW_VERSION:-?} is live and healthy (was ${OLD_VERSION:-?})."
echo
echo "Done. On the very first deploy, also run:"
echo "  docker compose exec app npm run seed"
echo "to create the initial admin account."
