#!/bin/bash
# Companion Relay readiness and discovery. A missing deployment is idle.
# The workflow must gate alert closure on the explicit recovered output.
set -euo pipefail
set -f

if (( $# )); then
  echo "Legacy node selectors are retired. Run without arguments for Companion." >&2
  exit 2
fi
relay=${COMPANION_RELAY_PUBLIC_URL:-}
if [[ -z "$relay" ]]; then
  echo "Companion Relay is not configured. Skipping network checks."
  exit 0
fi

fail() {
  echo "Companion Relay check failed: $1"
  exit 1
}

# Restrict the probe to the operator's public WSS origin. Resolve up front
# and pin all validated addresses so curl can try another family without
# another DNS lookup (multi-address --resolve requires curl 7.75+).
if [[ ! "$relay" =~ ^wss://([a-zA-Z0-9.-]+)(:([0-9]{1,5}))?/?$ ]]; then
  fail "expected a WSS origin without credentials, path, query or fragment"
fi
host=$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')
port=${BASH_REMATCH[3]:-443}
authority=$host
if [[ "$port" != 443 ]]; then authority="$host:$port"; fi
origin="https://$authority"
case "$host" in
  relay.heylinger.com|120.26.232.218|localhost|*.localhost|*.local|*.internal|*.|*..*|-*|.*)
    fail "retired or invalid host" ;;
esac
if [[ "$host" != *.* ]] || [[ "$port" == 0* ]] || (( 10#$port > 65535 )); then
  fail "invalid origin"
fi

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
    [[ "$std" =~ ^[A-Za-z0-9+/]{43}=$ ]] || return 1
    if [ -n "$out" ]; then
      out="${out};sha256//${std}"
    else
      out="sha256//${std}"
    fi
  done
  printf '%s' "$out"
}

args=(--proto '=https' --tlsv1.2 --noproxy '*' --globoff --retry 2 --retry-delay 5
  --retry-all-errors --max-time 10 --max-filesize 65536)
if [[ -n "${COMPANION_RELAY_CA_CERT:-}" ]]; then
  args+=(--cacert "$COMPANION_RELAY_CA_CERT")
fi
if [[ -n "${COMPANION_RELAY_SPKI_PINS:-}" ]]; then
  pins=$(format_pinnedpubkey "$COMPANION_RELAY_SPKI_PINS") || fail "invalid SPKI pin"
  [[ -n "$pins" ]] || fail "missing SPKI pin"
  args+=(--pinnedpubkey "$pins")
fi

addresses=$(getent ahosts "$host" | python3 -I -c '
import ipaddress, sys
addresses = [ipaddress.ip_address(line.split()[0]) for line in sys.stdin if line.strip()]
retired = ipaddress.ip_address("120.26.232.218")
if not addresses or any(not ip.is_global or ip.is_multicast or ip.is_reserved or
                        ip == retired or getattr(ip, "ipv4_mapped", None) for ip in addresses):
    sys.exit(1)
unique = sorted(dict.fromkeys(addresses), key=lambda ip: ip.version)
print(",".join(f"[{ip}]" if ip.version == 6 else str(ip) for ip in unique))
') || fail "DNS did not return only public addresses"
args+=(--resolve "$host:$port:$addresses")

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
probe() {
  local path=$1 file=$2 status
  status=$(curl -q -fsS "${args[@]}" -o "$file" --write-out '%{http_code}' -- "$origin/$path") ||
    fail "$path transport or TLS error"
  [[ "$status" == 200 ]] || fail "$path did not return 200"
}

probe readyz "$tmp/ready"
probe v1/relay/info "$tmp/info"
jq -en --slurpfile ready "$tmp/ready" --slurpfile info "$tmp/info" --arg url "wss://$authority" '
  ($ready | length) == 1 and ($info | length) == 1 and $ready[0].status == "ready" and
  ($ready[0].relay_pk | type == "string" and test("^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")) and
  $ready[0].relay_pk == $info[0].static_public_key and
  ($info[0].relay_url | ascii_downcase | sub("/$"; "") |
    . == $url or (($url | test(":[0-9]+$") | not) and . == ($url + ":443")))
' >/dev/null || fail "readiness, identity or advertised URL mismatch"

echo "Companion Relay readiness and discovery verified over HTTPS."
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf '%s\n' 'recovered=true' >> "$GITHUB_OUTPUT"
fi
