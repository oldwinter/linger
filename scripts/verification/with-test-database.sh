#!/usr/bin/env bash
# Always own the database. Never inherit a developer or shared test endpoint.
set -euo pipefail
unset TEST_DATABASE_URL TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE TEAMHUB_TEST_RUN_TOKEN
export TEAMHUB_TEST_DATABASE=isolated
if [[ -z ${E2E_REAL_PG_BIN:-} ]]; then
  exec apps/teamhub/scripts/with-test-database.sh "$@"
fi

bin=$E2E_REAL_PG_BIN
port=${TEAMHUB_TEST_POSTGRES_PORT:?missing isolated port}
[[ $port =~ ^[0-9]+$ && $port -gt 1024 && $port -lt 65536 && $port != 54339 && $port != 5432 ]]
[[ $("$bin/postgres" --version) == *"PostgreSQL) 17."* ]]
root=$(mktemp -d "${TMPDIR:-/tmp}/linger-agent-pg.XXXXXXXX")
child=
cleanup() {
  trap - EXIT
  trap '' INT TERM HUP
  if [[ -n "$child" ]]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" || true
  fi
  if [[ -e $root/data/postmaster.pid ]]; then
    "$bin/pg_ctl" -D "$root/data" -m immediate -w stop || exit 1
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP
trap 'exit 130' INT
PGPASSWORD=$(openssl rand -hex 20)
TEAMHUB_TEST_RUN_TOKEN=$(openssl rand -hex 16)
export PGPASSWORD TEAMHUB_TEST_RUN_TOKEN
export TEAMHUB_ARTIFACT_STORAGE_ROOT="$root/artifacts"
mkdir "$TEAMHUB_ARTIFACT_STORAGE_ROOT"
printf '%s\n' "$PGPASSWORD" > "$root/password"
"$bin/initdb" -D "$root/data" -U teamhub --pwfile="$root/password" -A scram-sha-256 --no-locale -E UTF8 >/dev/null
"$bin/pg_ctl" -D "$root/data" -l "$root/server.log" -w -o "-h 127.0.0.1 -k '' -p $port -F -c max_connections=128" start
"$bin/createdb" -h 127.0.0.1 -p "$port" -U teamhub teamhub_test_control
"$bin/psql" -X -h 127.0.0.1 -p "$port" -U teamhub -d teamhub_test_control -v ON_ERROR_STOP=1 \
  -c 'create table teamhub_test_sentinel(run_token text primary key)' \
  -c "insert into teamhub_test_sentinel values ('$TEAMHUB_TEST_RUN_TOKEN')" >/dev/null
export TEST_DATABASE_URL="postgres://teamhub:$PGPASSWORD@127.0.0.1:$port/teamhub_test_control?sslmode=disable"
"$@" &
child=$!
wait "$child"
child=
