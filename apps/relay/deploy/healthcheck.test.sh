#!/bin/bash
# Offline checks for healthcheck.sh. No network, GitHub token or Actions runner needed.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unset GLOBAL MAINLAND LEGACY STRICT URL CA PINS CLI

# Only these two commands are on the check's PATH. Record each invocation even
# on error so extra probes and unexpected plaintext fallbacks fail the test.
ln -s "$(command -v tr)" "$tmp/tr"
cat > "$tmp/curl" <<'CURL'
#!/bin/bash
set -eu
case ${!#} in
  https://relay.heylinger.com/healthz) node=G; response=$GLOBAL ;;
  "$RELAY_MAINLAND_HEALTH_URL") node=T; response=$MAINLAND ;;
  https://120.26.232.218:7787/healthz) node=T; response=$MAINLAND ;;
  http://120.26.232.218:7787/healthz) node=H; response=$LEGACY ;;
  *) node=X; response=200 ;;
esac
printf '%s %s\n' "$node" "$*" >> "$CALL_LOG"
# A transfer can fail even after the server sent a 200 header.
code=${response%%:*}
if [[ " $* " == *" --write-out %{http_code} "* ]]; then printf '%s' "$code"; fi
if [[ $response == *:* ]]; then exit "${response#*:}"; fi
if [[ $code -ge 400 && " $* " == *" -fsS "* ]]; then exit 22; fi
CURL
chmod +x "$tmp/curl"

fail() {
  echo "FAIL $name: $*" >&2
  cat "$tmp"/{calls,stdout,stderr,output} >&2
  exit 1
}

count=0
check() {
  local name=$1 expected_exit=$2 expected_calls=$3 expected_result=$4
  shift 4
  local rc=0 calls="" node args output="" stream
  local env_args=(PATH="$tmp" CALL_LOG="$tmp/calls"
    GLOBAL="${GLOBAL:-200}" MAINLAND="${MAINLAND:-200}" LEGACY="${LEGACY:-200}"
    RELAY_MAINLAND_REQUIRE_TLS="${STRICT:-0}" RELAY_MAINLAND_HEALTH_URL="${URL:-}"
    RELAY_MAINLAND_CA_CERT="${CA:-}" RELAY_MAINLAND_SPKI_PINS="${PINS:-}")
  if [[ ${CLI:-0} == 0 ]]; then env_args+=(GITHUB_OUTPUT="$tmp/output"); fi
  : > "$tmp/calls"
  echo 'existing=value' > "$tmp/output"
  env -i "${env_args[@]}" /bin/bash "$here/healthcheck.sh" "$@" > "$tmp/stdout" 2> "$tmp/stderr" || rc=$?
  [[ $rc == "$expected_exit" ]] || fail "exit $rc, expected $expected_exit"

  while read -r node args; do
    calls+=$node
    [[ $args == '-q '* && $args != *'--location'* && $args != *' -L'* ]] || fail "redirect policy"
    [[ $args == *'--retry 2 --retry-delay 5 --retry-all-errors --max-time 10 '* ]] || fail "retry policy"
    [[ $node == H || $args == *'--tlsv1.2 '* ]] || fail "missing TLS minimum"
    if [[ $node == T && -n ${URL:-} ]]; then
      [[ $args == *" $URL" ]] || fail "missing URL override"
    fi
    if [[ $node == T && -n ${CA:-} ]]; then
      [[ $args == *"--cacert $CA "* ]] || fail "missing CA"
    fi
    if [[ $node == T && -n ${PINS:-} ]]; then
      [[ $args == *'--pinnedpubkey sha256//+/8=;sha256//YWI= '* ]] || fail "dual pins"
    fi
    if [[ $node == T && -n ${PINS:-} && -z ${CA:-} ]]; then
      [[ $args == *'--insecure '* ]] || fail "pin-only verification"
    else
      [[ $args != *'--insecure '* ]] || fail "unexpected insecure request"
    fi
  done < "$tmp/calls"
  [[ $calls == "$expected_calls" ]] || fail "calls $calls, expected $expected_calls"

  if [[ $expected_result == recovered ]]; then output=$'\nrecovered=true'; fi
  [[ $(<"$tmp/output") == "existing=value$output" ]] || fail "unexpected GitHub output"
  if [[ $rc == 1 ]]; then
    [[ $(<"$tmp/stdout")$(<"$tmp/stderr") == *' DOWN '* ]] || fail "missing failure report"
  fi
  for stream in stdout stderr; do
    if [[ $expected_result == warning ]]; then
      [[ $(<"$tmp/$stream") == *'mainland WARN'* ]] || fail "missing warning on $stream"
    else
      [[ $(<"$tmp/$stream") != *'mainland WARN'* ]] || fail "unexpected warning on $stream"
    fi
  done
  count=$((count + 1))
}

# G = global HTTPS, T = mainland HTTPS, H = legacy HTTP. Values are
# HTTP status[:curl exit code]. All successful responses default to 200.
check healthy 0 GT recovered
MAINLAND=000:35 check handshake 0 GTH warning
MAINLAND=000:60 check certificate 0 GTH warning
MAINLAND=000:28 LEGACY=000:28 check timeout 1 GTH down
GLOBAL=000:28 check global-timeout 1 GT down
GLOBAL=503 MAINLAND=000:35 check global-down 1 GTH warning
MAINLAND=500 LEGACY=503 check both-down 1 GTH down
GLOBAL=301 check global-redirect 1 GT down
GLOBAL=204 check global-no-content 1 GT down
MAINLAND=302 check mainland-redirect 1 GT down
MAINLAND=204 check mainland-no-content 1 GT down
MAINLAND=000:35 LEGACY=302 check legacy-redirect 1 GTH down
MAINLAND=000:35 LEGACY=204 check legacy-no-content 1 GTH down
GLOBAL=200:28 check truncated-global 1 GT down
MAINLAND=200:28 check truncated-mainland 0 GTH warning
MAINLAND=000:35 LEGACY=200:28 check truncated-legacy 1 GTH down

STRICT=1 check strict 0 GT recovered
STRICT=1 MAINLAND=000:35 check strict-handshake 1 GT down
STRICT=1 MAINLAND=302 check strict-redirect 1 GT down
STRICT=1 MAINLAND=404 check strict-missing 1 GT down
CA=/test/ca MAINLAND=000:60 check bad-ca 1 GT down
PINS='-_8,sha256//YWI=' MAINLAND=000:90 check bad-pin 1 GT down
PINS='-_8,sha256//YWI=' check pin-only 0 GT recovered
PINS='-_8;sha256//YWI=' CA=/test/ca check ca-and-pins 0 GT recovered
PINS=' , ' check empty-pins 1 G down
URL=https://custom.invalid/healthz MAINLAND=000:28 check custom-timeout 1 GT down
URL=https://custom.invalid/healthz check custom-https 0 GT recovered
URL=http://custom.invalid/healthz check plaintext 1 G down
URL=custom.invalid/healthz check no-scheme 1 G down

check global-only 0 G none global
check mainland-only 0 T none mainland
MAINLAND=000:35 check mainland-transition 0 TH warning mainland
check repeated-global 0 GG none global global
check explicit-nodes 0 TG recovered mainland global
check unknown 2 '' none unknown
CLI=1 check no-output-file 0 GT none
echo "Passed $count offline Relay health checks."
