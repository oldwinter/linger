#!/usr/bin/env bash
# Always own the database. Never inherit a developer or shared test endpoint.
set -euo pipefail
unset TEST_DATABASE_URL TEAMHUB_ALLOW_EXTERNAL_TEST_DATABASE TEAMHUB_TEST_RUN_TOKEN
export TEAMHUB_TEST_DATABASE=isolated
if [[ -z ${E2E_REAL_PG_BIN:-} ]]; then
  exec apps/teamhub/scripts/with-test-database.sh "$@"
fi

unset WITH_TEST_DB_PGPASSWORD
bin=$E2E_REAL_PG_BIN
port=${TEAMHUB_TEST_POSTGRES_PORT:?missing isolated port}
[[ $port =~ ^[0-9]+$ && $port -gt 1024 && $port -lt 65536 && $port != 54339 && $port != 5432 ]]

# Isolate PostgreSQL binaries from missing or macOS encoding-only locale vars
# (which make Homebrew libintl query CoreFoundation/cfprefsd and spawn a thread
# before postmaster's pthread_is_threaded_np guard) and all host PG* overrides,
# without mutating the downstream test command's environment.
run_pg() {
  (
    local var
    export LC_ALL=C LANG=C
    unset LANGUAGE
    while IFS= read -r var; do
      if [[ -n $var && $var != LC_ALL ]]; then
        unset "$var"
      fi
    done < <(compgen -e LC_ || true)
    while IFS= read -r var; do
      if [[ -n $var ]]; then
        unset "$var"
      fi
    done < <(compgen -e PG || true)
    if [[ -n ${WITH_TEST_DB_PGPASSWORD+x} ]]; then
      export PGPASSWORD="$WITH_TEST_DB_PGPASSWORD"
      unset WITH_TEST_DB_PGPASSWORD
    fi
    exec "$@"
  )
}

print_sanitized_pg_log() {
  local log_file=$1
  if [[ ! -f $log_file || ! -r $log_file || ! -s $log_file ]]; then
    printf '[with-test-database] local PostgreSQL startup failed; server.log is missing or empty.\n' >&2
    return 0
  fi
  local root_real="" home_real="" sanitized=""
  if [[ -n ${root:-} && -d $root ]]; then
    root_real=$(cd -- "$root" 2>/dev/null && pwd -P || true)
  fi
  if [[ -n ${HOME:-} && -d $HOME ]]; then
    home_real=$(cd -- "$HOME" 2>/dev/null && pwd -P || true)
  fi
  # Pass dynamic redaction inputs via ENVIRON (never awk -v) so backslashes
  # and regex metacharacters are never interpreted, and fail closed to whole-line
  # redaction on any credentialed URI, sensitive keyword/header, or secret literal.
  sanitized=$(
    LC_ALL=C \
      WITH_TEST_DB_REDACT_ROOT="${root:-}" \
      WITH_TEST_DB_REDACT_ROOT_REAL="$root_real" \
      WITH_TEST_DB_REDACT_HOME="${HOME:-}" \
      WITH_TEST_DB_REDACT_HOME_REAL="$home_real" \
      WITH_TEST_DB_REDACT_PGPASSWORD="${PGPASSWORD:-}" \
      WITH_TEST_DB_REDACT_RUN_TOKEN="${TEAMHUB_TEST_RUN_TOKEN:-}" \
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
        function add_path_rule(raw, repl,    cleaned, i) {
          cleaned = strip_trailing_sep(raw)
          if (cleaned == "" || cleaned == "/" || cleaned == "\\" || cleaned ~ /^[A-Za-z]:\\?$/) return
          for (i = 1; i <= n_paths; i++) {
            if (path_needles[i] == cleaned) return
          }
          n_paths++
          path_needles[n_paths] = cleaned
          path_repls[n_paths] = repl
        }
        function sort_path_rules(    i, j, tmp_n, tmp_r) {
          for (i = 2; i <= n_paths; i++) {
            tmp_n = path_needles[i]
            tmp_r = path_repls[i]
            j = i - 1
            while (j >= 1 && length(path_needles[j]) < length(tmp_n)) {
              path_needles[j + 1] = path_needles[j]
              path_repls[j + 1] = path_repls[j]
              j--
            }
            path_needles[j + 1] = tmp_n
            path_repls[j + 1] = tmp_r
          }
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
        BEGIN {
          pw = ENVIRON["WITH_TEST_DB_REDACT_PGPASSWORD"]
          tok = ENVIRON["WITH_TEST_DB_REDACT_RUN_TOKEN"]
          n_paths = 0
          add_path_rule(ENVIRON["WITH_TEST_DB_REDACT_ROOT_REAL"], "[pg-temp-root]")
          add_path_rule(ENVIRON["WITH_TEST_DB_REDACT_ROOT"], "[pg-temp-root]")
          add_path_rule(ENVIRON["WITH_TEST_DB_REDACT_HOME_REAL"], "[home]")
          add_path_rule(ENVIRON["WITH_TEST_DB_REDACT_HOME"], "[home]")
          sort_path_rules()
          max_lines = 12
          count = 0
        }
        {
          line = $0
          gsub(/\033][^\007\033]*(\007|\033\\)/, "", line)
          gsub(/\033\[[0-9;?]*[ -\057]*[@-~]/, "", line)
          gsub(/[\001-\010\013-\037\177]/, "", line)
          sub(/^[ \t]+/, "", line)
          sub(/[ \t]+$/, "", line)
          if (line == "") next
          is_sensitive = 0
          if (index(line, "://") > 0 && index(line, "@") > 0) {
            is_sensitive = 1
          } else if (length(pw) > 0 && index(line, pw) > 0) {
            is_sensitive = 1
          } else if (length(tok) > 0 && index(line, tok) > 0) {
            is_sensitive = 1
          } else {
            lower = tolower(line)
            if (lower ~ /(password|passwd|secret|token|bearer|authorization|api[_-]?key|set-cookie|cookie|private[_-]?key|access[_-]?key|credential)/) {
              is_sensitive = 1
            } else if (lower ~ /(^|[^a-z0-9_])(pwd|pass)[[:space:]]*[:=]/) {
              is_sensitive = 1
            }
          }
          if (is_sensitive) {
            line = "[redacted diagnostic line]"
          } else {
            for (k = 1; k <= n_paths; k++) {
              line = replace_literal(line, path_needles[k], path_repls[k])
            }
            if (length(line) > 300) {
              line = substr(line, 1, 297) "..."
            }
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
      ' < "$log_file"
  ) || true
  if [[ -n $sanitized ]]; then
    printf '[with-test-database] local PostgreSQL startup failed; sanitized server.log tail:\n%s\n' "$sanitized" >&2
  else
    printf '[with-test-database] local PostgreSQL startup failed; server.log is missing or empty.\n' >&2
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
pg_ctl_status=0
run_pg "$bin/pg_ctl" -D "$root/data" -l "$root/server.log" -w -o "-h 127.0.0.1 -k '' -p $port -F -c max_connections=128" start || pg_ctl_status=$?
if [[ $pg_ctl_status -ne 0 ]]; then
  print_sanitized_pg_log "$root/server.log"
  exit "$pg_ctl_status"
fi
WITH_TEST_DB_PGPASSWORD="$PGPASSWORD" run_pg "$bin/createdb" -h 127.0.0.1 -p "$port" -U teamhub teamhub_test_control
WITH_TEST_DB_PGPASSWORD="$PGPASSWORD" run_pg "$bin/psql" -X -h 127.0.0.1 -p "$port" -U teamhub -d teamhub_test_control -v ON_ERROR_STOP=1 \
  -c 'create table teamhub_test_sentinel(run_token text primary key)' \
  -c "insert into teamhub_test_sentinel values ('$TEAMHUB_TEST_RUN_TOKEN')" >/dev/null
export TEST_DATABASE_URL="postgres://teamhub:$PGPASSWORD@127.0.0.1:$port/teamhub_test_control?sslmode=disable"
"$@" &
child=$!
wait "$child"
child=
