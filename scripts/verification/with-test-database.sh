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

# Isolate PostgreSQL binaries from missing or macOS encoding-only locale vars
# (which make Homebrew libintl query CoreFoundation/cfprefsd and spawn a thread
# before postmaster's pthread_is_threaded_np guard) and host PG* overrides,
# without mutating the downstream test command's environment.
run_pg() {
  (
    unset LANGUAGE LC_COLLATE LC_CTYPE LC_MESSAGES LC_MONETARY LC_NUMERIC LC_TIME \
      PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER \
      PGSERVICE PGSERVICEFILE PGPASSFILE PGOPTIONS \
      PGSSLMODE PGSSLCERT PGSSLKEY PGSSLROOTCERT PGSSLCRL PGSSLCRLDIR \
      PGSSLSNI PGSSLMINPROTOCOLVERSION PGSSLMAXPROTOCOLVERSION \
      PGGSSENCMODE PGGSSLIB PGCHANNELBINDING PGREQUIREPEER PGREQUIRESSL \
      PGKRBSRVNAME PGDATA PGCLIENTENCODING PGAPPNAME PGCONNECT_TIMEOUT \
      PGTARGETSESSIONATTRS
    export LC_ALL=C LANG=C
    exec "$@"
  )
}

print_sanitized_pg_log() {
  local log_file=$1
  [[ -s $log_file ]] || return 0
  local root_real="" home_real="" sanitized=""
  if [[ -n ${root:-} && -d $root ]]; then
    root_real=$(cd -- "$root" 2>/dev/null && pwd -P || true)
  fi
  if [[ -n ${HOME:-} && -d $HOME ]]; then
    home_real=$(cd -- "$HOME" 2>/dev/null && pwd -P || true)
  fi
  # Pass literal redaction targets via ENVIRON (never awk -v) so backslashes
  # such as Windows paths (C:\Users\team\name) or \n/\t tokens are never unescaped.
  sanitized=$(
    tail -n 200 -- "$log_file" | LC_ALL=C \
      WITH_TEST_DB_REDACT_PGPASSWORD="${PGPASSWORD:-}" \
      WITH_TEST_DB_REDACT_RUN_TOKEN="${TEAMHUB_TEST_RUN_TOKEN:-}" \
      WITH_TEST_DB_REDACT_ROOT_RAW="${root:-}" \
      WITH_TEST_DB_REDACT_ROOT_REAL="$root_real" \
      WITH_TEST_DB_REDACT_HOME_RAW="${HOME:-}" \
      WITH_TEST_DB_REDACT_HOME_REAL="$home_real" \
      awk '
        function strip_trailing_sep(p,    last) {
          while (length(p) > 1) {
            last = substr(p, length(p), 1)
            if (last == "/") {
              p = substr(p, 1, length(p) - 1)
            } else if (last == "\\") {
              if (length(p) == 3 && substr(p, 2, 1) == ":") break
              p = substr(p, 1, length(p) - 1)
            } else {
              break
            }
          }
          return p
        }
        function replace_literal(str, needle, repl,    out, pos, nlen) {
          nlen = length(needle)
          if (nlen == 0) return str
          out = ""
          while ((pos = index(str, needle)) > 0) {
            out = out substr(str, 1, pos - 1) repl
            str = substr(str, pos + nlen)
          }
          return out str
        }
        function redact_uri_credentials(str,    out, lower, at_pos, sep_pos, i, ch) {
          out = ""
          while (length(str) > 0) {
            lower = tolower(str)
            if (match(lower, /(postgresql|postgres|https|http):\/\//)) {
              out = out substr(str, 1, RSTART + RLENGTH - 1)
              str = substr(str, RSTART + RLENGTH)
              at_pos = 0
              sep_pos = length(str) + 1
              for (i = 1; i <= length(str); i++) {
                ch = substr(str, i, 1)
                if (ch == "@") {
                  at_pos = i
                } else if (ch ~ /[ \t\r\n"\047\/?#,;)>]/) {
                  sep_pos = i
                  break
                }
              }
              if (at_pos > 0 && at_pos < sep_pos) {
                out = out "[redacted]@"
                str = substr(str, at_pos + 1)
              }
            } else {
              out = out str
              break
            }
          }
          return out
        }
        function redact_secret_pairs(str,    lower) {
          lower = tolower(str)
          if (match(lower, /(password|authorization|set-cookie|cookie|secret|token|api_key|api-key|apikey)["\047]?[ \t]*[:=]/)) {
            str = substr(str, 1, RSTART + RLENGTH - 1) "[redacted]"
            lower = tolower(str)
          }
          if (match(lower, /(^|[^a-z0-9_])bearer[ \t]+[^ \t]+/)) {
            if (match(lower, /(^|[^a-z0-9_])bearer[ \t]+/)) {
              str = substr(str, 1, RSTART + RLENGTH - 1) "[redacted]"
            }
          }
          return str
        }
        BEGIN {
          pw = ENVIRON["WITH_TEST_DB_REDACT_PGPASSWORD"]
          tok = ENVIRON["WITH_TEST_DB_REDACT_RUN_TOKEN"]
          root_raw = strip_trailing_sep(ENVIRON["WITH_TEST_DB_REDACT_ROOT_RAW"])
          root_real = strip_trailing_sep(ENVIRON["WITH_TEST_DB_REDACT_ROOT_REAL"])
          home_raw = strip_trailing_sep(ENVIRON["WITH_TEST_DB_REDACT_HOME_RAW"])
          home_real = strip_trailing_sep(ENVIRON["WITH_TEST_DB_REDACT_HOME_REAL"])
          if (root_raw == "/" || root_raw == "\\") root_raw = ""
          if (root_real == "/" || root_real == "\\") root_real = ""
          if (home_raw == "/" || home_raw == "\\") home_raw = ""
          if (home_real == "/" || home_real == "\\") home_real = ""
          max_lines = 12
          count = 0
        }
        {
          line = $0
          gsub(/\033\[[0-9;?]*[A-Za-z]/, "", line)
          gsub(/[\001-\010\013-\037\177]/, "", line)
          sub(/^[ \t]+/, "", line)
          sub(/[ \t]+$/, "", line)
          if (line == "") next
          if (length(pw) > 0) line = replace_literal(line, pw, "[redacted]")
          if (length(tok) > 0) line = replace_literal(line, tok, "[redacted]")
          if (length(root_real) > 0) line = replace_literal(line, root_real, "[pg-temp-root]")
          if (length(root_raw) > 0) line = replace_literal(line, root_raw, "[pg-temp-root]")
          if (length(home_real) > 0) line = replace_literal(line, home_real, "[home]")
          if (length(home_raw) > 0) line = replace_literal(line, home_raw, "[home]")
          line = redact_uri_credentials(line)
          line = redact_secret_pairs(line)
          if (length(line) > 300) {
            line = substr(line, 1, 297) "..."
          }
          count++
          buf[(count - 1) % max_lines] = line
        }
        END {
          start = count > max_lines ? count - max_lines : 0
          for (i = start; i < count; i++) {
            print buf[i % max_lines]
          }
        }
      '
  ) || true
  if [[ -n $sanitized ]]; then
    printf 'with-test-database.sh: temporary PostgreSQL startup log (sanitized tail):\n%s\n' "$sanitized" >&2
  fi
}

[[ $(run_pg "$bin/postgres" --version) == *"PostgreSQL) 17."* ]]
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
    run_pg "$bin/pg_ctl" -D "$root/data" -m immediate -w stop || exit 1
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
run_pg "$bin/initdb" -D "$root/data" -U teamhub --pwfile="$root/password" -A scram-sha-256 --no-locale -E UTF8 >/dev/null
if ! run_pg "$bin/pg_ctl" -D "$root/data" -l "$root/server.log" -w -o "-h 127.0.0.1 -k '' -p $port -F -c max_connections=128" start; then
  print_sanitized_pg_log "$root/server.log"
  exit 1
fi
run_pg "$bin/createdb" -h 127.0.0.1 -p "$port" -U teamhub teamhub_test_control
run_pg "$bin/psql" -X -h 127.0.0.1 -p "$port" -U teamhub -d teamhub_test_control -v ON_ERROR_STOP=1 \
  -c 'create table teamhub_test_sentinel(run_token text primary key)' \
  -c "insert into teamhub_test_sentinel values ('$TEAMHUB_TEST_RUN_TOKEN')" >/dev/null
export TEST_DATABASE_URL="postgres://teamhub:$PGPASSWORD@127.0.0.1:$port/teamhub_test_control?sslmode=disable"
"$@" &
child=$!
wait "$child"
child=
