#!/usr/bin/env bash
set -euo pipefail

# Standalone local & CI verification gate for apps/web-installer:
#   1. gofmt check
#   2. go vet (all packages)
#   3. golangci-lint (when available)
#   4. go test -race (unit + mock HTTPS/HTTP end-to-end tests)
#   5. 3-platform cross-build (darwin/arm64 + .app + ULMO .dmg, linux/amd64, windows/amd64)
#   6. <= 10 MB hard size gate

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$(cd -- "$script_dir/.." && pwd)"
repo_root="$(cd -- "$app_dir/../.." && pwd)"

if [[ -z "${GOTOOLCHAIN:-}" || "${GOTOOLCHAIN:-}" == "auto" ]]; then
  pinned_tc="$(sed -n 's/^toolchain //p' "$app_dir/go.mod" | head -n 1)"
  if [[ -n "$pinned_tc" ]]; then
    export GOTOOLCHAIN="$pinned_tc"
  fi
fi

cd "$app_dir"

echo "==> [1/5] gofmt check"
unformatted="$(gofmt -l cmd internal)"
if [[ -n "$unformatted" ]]; then
  echo "The following Go files are not gofmt-formatted:" >&2
  printf '%s\n' "$unformatted" >&2
  exit 1
fi

echo "==> [2/5] go vet"
CGO_ENABLED=0 go vet -trimpath ./...

if command -v golangci-lint >/dev/null 2>&1 && [[ -f "$repo_root/.golangci.yml" ]]; then
  echo "==> [3/5] golangci-lint"
  golangci-lint run --config "$repo_root/.golangci.yml" ./...
else
  echo "==> [3/5] golangci-lint (skipped: binary not installed)"
fi

echo "==> [4/5] go test -race (unit + E2E mock release tests)"
CGO_ENABLED=1 go test -trimpath -race -count=1 ./...

echo "==> [5/5] cross-platform build + <= 10 MB hard size gate"
bash "$script_dir/build.sh" --out "$app_dir/dist"
