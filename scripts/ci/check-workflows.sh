#!/usr/bin/env bash
set -euo pipefail

# Lints all GitHub Actions workflow files with pinned actionlint + shellcheck.
# Runs in CI `repository-gate` and locally on macOS/Linux.

ACTIONLINT_VERSION="1.7.12"
ACTIONLINT_SHA256_LINUX_AMD64="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
ACTIONLINT_SHA256_LINUX_ARM64="325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6"
ACTIONLINT_SHA256_DARWIN_AMD64="5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644"
ACTIONLINT_SHA256_DARWIN_ARM64="aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f"

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum <"$1" | cut -d' ' -f1
  else
    shasum -a 256 <"$1" | cut -d' ' -f1
  fi
}

resolve_platform_asset() {
  local os arch
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in
    x86_64 | amd64) arch="amd64" ;;
    arm64 | aarch64) arch="arm64" ;;
    *)
      echo "check-workflows: unsupported CPU architecture: $arch" >&2
      exit 1
      ;;
  esac
  case "${os}_${arch}" in
    linux_amd64) printf '%s %s\n' "actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz" "$ACTIONLINT_SHA256_LINUX_AMD64" ;;
    linux_arm64) printf '%s %s\n' "actionlint_${ACTIONLINT_VERSION}_linux_arm64.tar.gz" "$ACTIONLINT_SHA256_LINUX_ARM64" ;;
    darwin_amd64) printf '%s %s\n' "actionlint_${ACTIONLINT_VERSION}_darwin_amd64.tar.gz" "$ACTIONLINT_SHA256_DARWIN_AMD64" ;;
    darwin_arm64) printf '%s %s\n' "actionlint_${ACTIONLINT_VERSION}_darwin_arm64.tar.gz" "$ACTIONLINT_SHA256_DARWIN_ARM64" ;;
    *)
      echo "check-workflows: unsupported OS/arch: ${os}_${arch}" >&2
      exit 1
      ;;
  esac
}

resolve_actionlint() {
  if [[ -n "${ACTIONLINT_BIN:-}" ]]; then
    [[ -x "$ACTIONLINT_BIN" ]] || {
      echo "check-workflows: ACTIONLINT_BIN is not executable: $ACTIONLINT_BIN" >&2
      exit 1
    }
    printf '%s\n' "$ACTIONLINT_BIN"
    return 0
  fi

  local existing
  existing="$(command -v actionlint || true)"
  if [[ -n "$existing" ]]; then
    local installed_ver
    installed_ver="$("$existing" -version 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
    if [[ "$installed_ver" == "$ACTIONLINT_VERSION" ]]; then
      printf '%s\n' "$existing"
      return 0
    fi
  fi

  local asset expected_sha cache_dir bin archive part actual_sha url
  read -r asset expected_sha <<<"$(resolve_platform_asset)"
  cache_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/linger-actionlint-${ACTIONLINT_VERSION}"
  bin="$cache_dir/actionlint"
  if [[ -x "$bin" ]]; then
    printf '%s\n' "$bin"
    return 0
  fi

  mkdir -p "$cache_dir"
  archive="$cache_dir/$asset"
  part="$archive.part.$$"
  url="https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/${asset}"
  curl -fsSL --retry 3 --connect-timeout 30 --max-time 120 -o "$part" "$url"
  actual_sha="$(sha256_of "$part")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    rm -f "$part"
    echo "check-workflows: actionlint SHA-256 mismatch for $asset (expected $expected_sha, got $actual_sha)" >&2
    exit 1
  fi
  mv "$part" "$archive"
  tar -xzf "$archive" -C "$cache_dir" actionlint
  chmod 0755 "$bin"
  rm -f "$archive"
  printf '%s\n' "$bin"
}

resolve_shellcheck() {
  local sc candidate
  sc="$(command -v shellcheck || true)"
  if [[ -z "$sc" ]]; then
    for candidate in \
      "$HOME/.local/bin/shellcheck" \
      /home/linuxbrew/.linuxbrew/bin/shellcheck \
      /opt/homebrew/bin/shellcheck; do
      if [[ -x "$candidate" ]]; then
        sc="$candidate"
        break
      fi
    done
  fi
  if [[ -n "$sc" ]]; then
    printf '%s\n' "$sc"
    return 0
  fi
  if [[ "${CI:-}" == "true" ]] && command -v apt-get >/dev/null 2>&1; then
    if [[ "$(id -u)" -eq 0 ]]; then
      apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=3 update -q >&2
      apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=3 install -y -q shellcheck >&2
      sc="$(command -v shellcheck || true)"
    elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
      sudo apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=3 update -q >&2
      sudo apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=3 install -y -q shellcheck >&2
      sc="$(command -v shellcheck || true)"
    fi
  fi
  if [[ -z "$sc" ]]; then
    echo "check-workflows: shellcheck is required alongside actionlint (install via brew install shellcheck or apt-get install shellcheck)" >&2
    exit 1
  fi
  printf '%s\n' "$sc"
}

actionlint_bin="$(resolve_actionlint)"
shellcheck_bin="$(resolve_shellcheck)"

echo "check-workflows: actionlint=$("$actionlint_bin" -version | head -n 1) shellcheck=$("$shellcheck_bin" --version | awk '/^version:/ {print $2}')"

# Pass 1: Lint ALL workflows in .github/workflows/*.yml for invalid expressions,
# contexts, inputs, runner labels, and shellcheck errors/warnings (filtering only
# info/style hints such as SC2016 on JS template strings inside `node -e '...'`
# and shellcheck 0.11+ warnings SC2336/SC2337 in untouched upstream workflows).
"$actionlint_bin" -no-color -shellcheck "$shellcheck_bin" \
  -ignore 'shellcheck reported issue in this script: SC[0-9]+:(info|style):' \
  -ignore 'shellcheck reported issue in this script: SC233[67]:warning:' \
  .github/workflows/*.yml

# Pass 2: Strict zero-ignore pass on fork-owned workflows.
fork_workflows=()
for wf in \
  .github/workflows/release.yml \
  .github/workflows/release-channels.yml \
  .github/workflows/p0-agent-runtime-gate.yml \
  .github/workflows/computer-go-race-stress.yml \
  .github/workflows/mobile-ci.yml \
  .github/workflows/mobile-ios-lighthouse.yml \
  .github/workflows/web-installer.yml \
  .github/workflows/evolution-ratchet.yml; do
  if [[ -f "$wf" ]]; then
    fork_workflows+=("$wf")
  fi
done
if [[ "${#fork_workflows[@]}" -gt 0 ]]; then
  "$actionlint_bin" -no-color -shellcheck "$shellcheck_bin" "${fork_workflows[@]}"
fi

echo "check-workflows: PASS (all workflows clean)"
