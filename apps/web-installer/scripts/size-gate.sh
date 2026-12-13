#!/usr/bin/env bash
set -euo pipefail

# Enforces the hard <= 10 MB size ceiling on all built LingerX Web Installer
# deliverables and prints a precise byte/MB comparison table against v0.5.0.

dir=""
prefix="LingerX-Installer"
max_bytes=10000000
json_out=""

while (($# > 0)); do
  case "$1" in
    --dir)
      dir="$2"
      shift 2
      ;;
    --prefix)
      prefix="$2"
      shift 2
      ;;
    --max-bytes)
      max_bytes="$2"
      shift 2
      ;;
    --json-out)
      json_out="$2"
      shift 2
      ;;
    *)
      echo "Usage: $0 --dir <dist-dir> [--prefix <name-prefix>] [--max-bytes <bytes>] [--json-out <file>]" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$dir" || ! -d "$dir" ]]; then
  echo "size-gate: --dir must point to an existing build output directory" >&2
  exit 2
fi

for req in \
  "${prefix}-darwin-arm64" \
  "${prefix}-linux-x64" \
  "${prefix}-windows-x64.exe"; do
  if [[ ! -f "$dir/$req" ]]; then
    echo "size-gate: missing built artifact: $req" >&2
    exit 1
  fi
done

file_size_bytes() {
  wc -c <"$1" | tr -d '[:space:]'
}

max_mb="$(awk -v b="$max_bytes" 'BEGIN { printf "%.2f", b / 1000000.0 }')"
printf '=== LingerX Web Installer Size Gate (limit: <= %s MB / %s bytes) ===\n' "$max_mb" "$max_bytes"
printf '%-38s %-26s %11s %7s %7s %12s %8s\n' "Artifact" "Platform" "Bytes" "MB" "MiB" "vs v0.5.0" "Status"
printf '%0.s-' {1..116}
printf '\n'

# Format: filename|platform_label|v0.5.0_baseline_mb
entries=(
  "${prefix}-macos-arm64.dmg|darwin/arm64 (.dmg ULMO)|360.1"
  "${prefix}-darwin-arm64|darwin/arm64 (raw binary)|360.1"
  "${prefix}-linux-x64|linux/amd64 (binary)|323.7"
  "${prefix}-windows-x64.exe|windows/amd64 (.exe)|640.6"
)

failed=0
json_items=""

for entry in "${entries[@]}"; do
  IFS='|' read -r name platform baseline_mb <<<"$entry"
  full="$dir/$name"
  [[ -f "$full" ]] || continue

  bytes="$(file_size_bytes "$full")"
  mb="$(awk -v b="$bytes" 'BEGIN { printf "%.3f", b / 1000000.0 }')"
  mb_disp="$(awk -v b="$bytes" 'BEGIN { printf "%.2f", b / 1000000.0 }')"
  mib="$(awk -v b="$bytes" 'BEGIN { printf "%.3f", b / 1048576.0 }')"
  mib_disp="$(awk -v b="$bytes" 'BEGIN { printf "%.2f", b / 1048576.0 }')"
  reduction="$(awk -v b="$bytes" -v base="$baseline_mb" 'BEGIN { printf "%.2f", (1.0 - (b / 1000000.0) / base) * 100.0 }')"

  if ((bytes <= max_bytes)); then
    status="PASS"
    passed_json="true"
  else
    status="FAIL"
    passed_json="false"
    failed=1
  fi

  printf '%-38s %-26s %11s %7s %7s %11s%% %8s\n' \
    "$name" "$platform" "$bytes" "$mb_disp" "$mib_disp" "$reduction" "$status"

  item=$(printf '    {"artifact":"%s","platform":"%s","bytes":%s,"mb":%s,"mib":%s,"baselineV050MB":%s,"reductionPercent":%s,"maxBytes":%s,"passed":%s}' \
    "$name" "$platform" "$bytes" "$mb" "$mib" "$baseline_mb" "$reduction" "$max_bytes" "$passed_json")
  if [[ -n "$json_items" ]]; then
    json_items="${json_items},"$'\n'"${item}"
  else
    json_items="${item}"
  fi
done

if [[ -n "$json_out" ]]; then
  printf '{\n  "maxBytes": %s,\n  "artifacts": [\n%s\n  ]\n}\n' "$max_bytes" "$json_items" >"$json_out"
fi

if ((failed != 0)); then
  echo "size-gate: FAIL (one or more deliverables exceeded ${max_bytes} bytes)" >&2
  exit 1
fi

echo ""
echo "size-gate: PASS (all deliverables are within the <= 10 MB ceiling)"
