#!/bin/bash
# Offline. PATH shadows DNS, curl and gh, and the probe receives a clean environment.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
url=wss://companion.example
cat > "$tmp/getent" <<'EOF'
#!/bin/bash
set -eu
echo dns >> "$LOG"
[[ "$1" == ahosts && "$2" == companion.example ]] || exit 2
case "$CASE" in
  dns) exit 2 ;;
  dual-*) printf '2606:4700::1111 STREAM\n11.22.33.44 STREAM\n11.22.33.44 DGRAM\n' ;;
  retired-dns) echo "120.26.232.218 STREAM" ;;
  private) echo "192.168.0.10 STREAM" ;;
  mixed) printf '11.22.33.44 STREAM\n::1 STREAM\n' ;;
  *) echo "11.22.33.44 STREAM" ;;
esac
EOF
cat > "$tmp/gh" <<'EOF'
#!/bin/bash
echo gh >> "$LOG"
exit 99
EOF
cat > "$tmp/curl" <<'EOF'
#!/bin/bash
set -eu
echo "curl $*" >> "$LOG"
[[ "$1" == -q ]] || exit 90
case "$CASE" in
  dual-*)
    # Simulate a runner with only one usable family. Both addresses must
    # reach curl in a single pinned resolution, without additional lookups.
    [[ " $* " == *" --resolve companion.example:443:11.22.33.44,[2606:4700::1111] "* ]] || exit 7
    case "$CASE" in
      dual-down) exit 7 ;;
      dual-tls) exit 60 ;;
      dual-v4|dual-v6) ;;
      *) exit 91 ;;
    esac ;;
esac
while (( $# )); do
  case "$1" in
    -o) shift; file=$1 ;;
    --) shift; break ;;
    -L|--location|-k|--insecure) exit 91 ;;
  esac
  shift
done
[[ $# == 1 ]] || exit 92
case "$1" in
  https://companion.example/readyz|https://companion.example:9443/readyz)
    case "$CASE" in
      tls) echo 200; exit 60 ;;
      timeout) exit 28 ;;
      ready-*) echo "${CASE#ready-}"; exit 0 ;;
      split-body) printf '{"status":"ready","relay_pk":"%s"}\n{"relay_url":"%s","static_public_key":"%s"}' "$KEY" "$COMPANION_RELAY_PUBLIC_URL" "$KEY" > "$file" ;;
      unhealthy) echo '{"status":"starting"}' > "$file" ;;
      *) printf '{"status":"ready","relay_pk":"%s"}' "$KEY" > "$file" ;;
    esac ;;
  https://companion.example/v1/relay/info|https://companion.example:9443/v1/relay/info)
    url=${COMPANION_RELAY_PUBLIC_URL%/}
    case "$CASE" in
      info-[0-9]*) echo "${CASE#info-}"; exit 0 ;;
      canonical) url=wss://companion.example ;;
      info-case) url=wss://Companion.Example:443/ ;;
      info-invalid) url=wss://companion.example:9443:443 ;;
      info-port) url=wss://companion.example:9443 ;;
      mismatch) url=wss://other.example ;;
      downgrade) url=ws://companion.example ;;
      rotated) KEY="B${KEY:1}" ;;
      split-body) : > "$file"; echo 200; exit 0 ;;
      empty) KEY="" ;;
      broken) echo '{' > "$file"; echo 200; exit 0 ;;
      pin-failure) exit 90 ;;
    esac
    printf '{"relay_url":"%s","static_public_key":"%s"}' "$url" "$KEY" > "$file" ;;
  *) exit 93 ;;
esac
printf 200
EOF
chmod +x "$tmp/curl" "$tmp/gh" "$tmp/getent"
count=0
check() {
  local name=$1 target=$2 expected=$3 probes=$4 actual=0 signal="" output="$tmp/output" pin=""
  shift 4
  : > "$tmp/log"
  : > "$tmp/output"
  case "$name" in
    pinned|pin-failure) pin="$key;$key" ;;
    bad-pin) pin=invalid ;;
    no-output) output="" ;;
  esac
  env -i PATH="$tmp:$PATH" HOME="$tmp" TMPDIR="$tmp" LOG="$tmp/log" CASE="$name" KEY="$key" \
    GITHUB_OUTPUT="$output" COMPANION_RELAY_PUBLIC_URL="$target" COMPANION_RELAY_CA_CERT="$tmp/ca" \
    COMPANION_RELAY_SPKI_PINS="$pin" RELAY_MAINLAND_HEALTH_URL=http://old.example \
    "$here/healthcheck.sh" "$@" > "$tmp/stdout" 2>&1 || actual=$?
  if [[ "$expected" == ok ]]; then
    expected=0
    signal=recovered=true
  fi
  if [[ "$expected" != "$actual" || "$signal" != "$(cat "$tmp/output")" ||
        "$(grep -c '^curl ' "$tmp/log" || true)" != "$probes" ]] || grep -q '^gh' "$tmp/log"; then
    echo "FAIL $name: status $actual, expected $expected" >&2
    cat "$tmp/log" "$tmp/stdout" "$tmp/output" >&2
    exit 1
  fi
  if [[ "$name" == pinned ]]; then
    grep -q -- '--proto =https --tlsv1.2' "$tmp/log"
    grep -q -- '--retry 2 --retry-delay 5 --retry-all-errors --max-time 10' "$tmp/log"
    grep -q -- "--cacert $tmp/ca --pinnedpubkey sha256//$key=;sha256//$key=" "$tmp/log"
    grep -q -- '--resolve companion.example:9443:11.22.33.44' "$tmp/log"
  fi
  if [[ "$name" == unset ]]; then
    [[ ! -s "$tmp/log" ]]
  fi
  count=$((count + 1))
}
check unset "" 0 0
check ready "$url" ok 2
check pinned "$url:9443/" ok 2
check no-output "$url" 0 2
for node in global mainland; do check "$node" "$url" 2 0 "$node"; done
for bad in ws://companion.example http://companion.example https://companion.example wss://localhost \
  wss://relay.heylinger.com wss://120.26.232.218:7787 wss://name@companion.example \
  "$url/path" "$url?query" "$url#fragment" "$url:0" "$url:65536"; do
  check invalid "$bad" 1 0
done
for failure in dns private mixed retired-dns bad-pin; do check "$failure" "$url" 1 0; done
for failure in tls timeout; do check "$failure" "$url" 1 1; done
for status in 000 204 301 302 403 500; do
  check "ready-$status" "$url" 1 1
  check "info-$status" "$url" 1 2
done
for failure in unhealthy mismatch downgrade rotated empty split-body broken pin-failure; do
  check "$failure" "$url" 1 2
done
check dual-v4 "$url" ok 2
check dual-v6 "$url" ok 2
check dual-down "$url" 1 1
check dual-tls "$url" 1 1
check canonical "wss://Companion.Example:443/" ok 2
check info-case "$url" ok 2
check info-port "$url" 1 2
check info-invalid "$url:9443" 1 2
echo "PASS: $count offline Companion health checks"
