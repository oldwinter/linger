#!/bin/bash
# Checks the official Relay nodes' public /healthz over TLS 1.2+. Exits 1 when
# any node does not answer 200 within three tries. The addresses mirror the
# official nodes TeamHub lists in internal/mobilerelay.
#
#   apps/relay/deploy/healthcheck.sh            # both nodes
#   apps/relay/deploy/healthcheck.sh global     # one node
#
# Mainland TLS verification options:
#   RELAY_MAINLAND_HEALTH_URL   Override https://120.26.232.218:7787/healthz.
#   RELAY_MAINLAND_CA_CERT      Custom CA bundle path for IP-SAN/private CA certs.
#   RELAY_MAINLAND_SPKI_PINS    Comma- or semicolon-separated SHA-256 SPKI pins
#                               (unpadded base64url or sha256//<std-base64>)
#                               enforced via curl --pinnedpubkey (supports
#                               primary + backup dual pins for rotation).
#   RELAY_MAINLAND_REQUIRE_TLS  Set to 1 after the mainland TLS cutover to fail
#                               closed without checking the legacy plaintext URL.
set -uo pipefail

MAINLAND_TLS_URL=${RELAY_MAINLAND_HEALTH_URL:-https://120.26.232.218:7787/healthz}
MAINLAND_LEGACY_HTTP_URL="http://120.26.232.218:7787/healthz"

# format_pinnedpubkey converts comma/semicolon-separated SPKI pins (unpadded
# base64url or standard sha256//<base64>) into curl's --pinnedpubkey syntax.
format_pinnedpubkey() {
  local raw=$1
  local out="" item cleaned std pad
  local IFS=',;'
  for item in $raw; do
    cleaned=$(printf '%s' "$item" | tr -d '[:space:]')
    [ -n "$cleaned" ] || continue
    cleaned=${cleaned#sha256//}
    cleaned=${cleaned#sha256/}
    cleaned=${cleaned#sha256:}
    std=$(printf '%s' "$cleaned" | tr -- '-_' '+/')
    pad=$(( (4 - ${#std} % 4) % 4 ))
    case $pad in
      1) std="${std}=" ;;
      2) std="${std}==" ;;
      3) std="${std}===" ;;
    esac
    if [ -n "$out" ]; then
      out="${out};sha256//${std}"
    else
      out="sha256//${std}"
    fi
  done
  printf '%s' "$out"
}

check_global() {
  local url="https://relay.heylinger.com/healthz"
  if curl -fsS --tlsv1.2 --retry 2 --retry-delay 5 --retry-all-errors --max-time 10 -o /dev/null "$url"; then
    echo "global ok ($url)"
    return 0
  fi
  echo "global DOWN ($url)"
  return 1
}

check_mainland() {
  local url="$MAINLAND_TLS_URL"
  local curl_args=(--tlsv1.2 --retry 2 --retry-delay 5 --retry-all-errors --max-time 10 -o /dev/null)
  local strict_tls=0

  if [ "${RELAY_MAINLAND_REQUIRE_TLS:-0}" = "1" ] || [ -n "${RELAY_MAINLAND_HEALTH_URL:-}" ]; then
    strict_tls=1
  fi
  if [ -n "${RELAY_MAINLAND_CA_CERT:-}" ]; then
    curl_args+=(--cacert "$RELAY_MAINLAND_CA_CERT")
    strict_tls=1
  fi
  if [ -n "${RELAY_MAINLAND_SPKI_PINS:-}" ]; then
    local pinned
    pinned=$(format_pinnedpubkey "$RELAY_MAINLAND_SPKI_PINS")
    if [ -z "$pinned" ]; then
      echo "mainland DOWN (invalid RELAY_MAINLAND_SPKI_PINS)" >&2
      return 1
    fi
    curl_args+=(--pinnedpubkey "$pinned")
    if [ -z "${RELAY_MAINLAND_CA_CERT:-}" ]; then
      # Self-signed IP-SAN certificates verify against exact leaf SPKI pins.
      curl_args+=(--insecure)
    fi
    strict_tls=1
  fi

  if curl -fsS "${curl_args[@]}" "$url"; then
    echo "mainland ok ($url)"
    return 0
  fi

  # Pre-cutover transition window: while the live host still awaits operator TLS
  # rollout and strict TLS flags are not set, verify the legacy plaintext
  # endpoint and surface an explicit migration warning instead of falsely
  # reporting an outage before cutover.
  if [ "$strict_tls" -eq 0 ] &&
     curl -fsS --retry 2 --retry-delay 5 --retry-all-errors --max-time 10 -o /dev/null "$MAINLAND_LEGACY_HTTP_URL"; then
    echo "mainland WARN: TLS endpoint unavailable ($url); legacy plaintext endpoint still responding ($MAINLAND_LEGACY_HTTP_URL) — complete TLS cutover per OPERATIONS.md and set RELAY_MAINLAND_REQUIRE_TLS=1" >&2
    return 0
  fi

  echo "mainland DOWN ($url)"
  return 1
}

failed=0
for node in ${*:-global mainland}; do
  case $node in
    global) check_global || failed=1 ;;
    mainland) check_mainland || failed=1 ;;
    *) echo "unknown node: $node" >&2; exit 2 ;;
  esac
done
exit $failed
